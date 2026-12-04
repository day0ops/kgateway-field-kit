import { Feature } from '../../src/lib/feature.js';
import { KubernetesHelper, CommandRunner } from '../../src/lib/common.js';

const CERT_MANAGER_CHART_VERSION = '1.21.3';

/**
 * Installs cert-manager and a self-signed ClusterIssuer, plus an optional Let's
 * Encrypt DNS-01 ClusterIssuer (`route53`, zero credentials via the EKS worker
 * node's IAM policy, or `cloudflare`, via CLOUDFLARE_API_TOKEN for local/BYO).
 */
export class CertManagerFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.chartVersion = config.version || CERT_MANAGER_CHART_VERSION;
    this.certManagerNamespace = config.namespace || 'cert-manager';
    this.letsencryptEnabled = config.letsencrypt?.enabled === true;
    this.letsencryptStaging = config.letsencrypt?.staging !== false;
    this.letsencryptEmail = config.letsencrypt?.email || '';
    this.letsencryptProvider = config.letsencrypt?.provider || 'route53';
    this.letsencryptRegion = config.letsencrypt?.region || 'us-east-1';
    this.cloudflareApiTokenSecretName = 'cert-manager-cloudflare-api-token';
  }

  validate() {
    if (
      this.letsencryptEnabled &&
      this.letsencryptProvider === 'cloudflare' &&
      !process.env.CLOUDFLARE_API_TOKEN
    ) {
      throw new Error(
        'cert-manager: CLOUDFLARE_API_TOKEN environment variable is required for letsencrypt.provider=cloudflare',
      );
    }
    return true;
  }

  async deploy() {
    this.log('Installing cert-manager...', 'info');

    await this.installCRDs();
    await KubernetesHelper.ensureNamespace(this.certManagerNamespace, this.spinner);
    await this.addHelmRepo();
    await this.installCertManager();
    await this.waitForCertManager();
    await this.createSelfSignedIssuer();

    if (this.letsencryptEnabled && this.letsencryptEmail) {
      if (this.letsencryptProvider === 'cloudflare') {
        await this.createCloudflareApiTokenSecret();
      }
      await this.createLetsEncryptDnsIssuer();
    }

    this.log('cert-manager installed successfully', 'success');
  }

  async installCRDs() {
    const crdUrl = `https://github.com/cert-manager/cert-manager/releases/download/v${this.chartVersion}/cert-manager.crds.yaml`;
    try {
      await KubernetesHelper.kubectl(['apply', '-f', crdUrl], { spinner: this.spinner });
    } catch (error) {
      throw new Error(`Failed to install cert-manager CRDs: ${error.message}`, { cause: error });
    }
  }

  async addHelmRepo() {
    await CommandRunner.run('helm', ['repo', 'add', 'jetstack', 'https://charts.jetstack.io'], {
      ignoreError: true,
    });
    await CommandRunner.run('helm', ['repo', 'update', 'jetstack'], { ignoreError: true });
  }

  async installCertManager() {
    const helmArgs = [
      'upgrade',
      '-i',
      'cert-manager',
      'jetstack/cert-manager',
      '-n',
      this.certManagerNamespace,
      '--version',
      this.chartVersion,
      '--create-namespace',
      '--set',
      'crds.enabled=false',
      // Enables the gateway-shim controller, which auto-issues a Certificate for any Gateway
      // listener that references a ClusterIssuer via the cert-manager.io/cluster-issuer
      // annotation - without this, gateway-shim is a disabled controller by default and no
      // Certificate is ever created for a Gateway's TLS listener.
      '--set',
      'config.gatewayAPI.enabled=true',
      '--wait',
      '--timeout',
      '5m',
    ];
    await KubernetesHelper.helm(helmArgs);
  }

  async waitForCertManager() {
    for (const deployment of ['cert-manager', 'cert-manager-webhook', 'cert-manager-cainjector']) {
      try {
        await KubernetesHelper.waitForDeployment(
          this.certManagerNamespace,
          deployment,
          300,
          this.spinner,
        );
      } catch (error) {
        this.log(`Warning: Deployment ${deployment} may not be ready: ${error.message}`, 'warn');
      }
    }
  }

  /**
   * Retries applying a resource the cert-manager webhook must admission-review (e.g. a
   * ClusterIssuer). The webhook Deployment can report Ready before its serving
   * certificate (provisioned by cainjector) is actually usable, so the first apply
   * right after waitForCertManager() can fail with "failed calling webhook ...
   * context deadline exceeded" - retrying with a short delay clears this reliably.
   */
  async applyWithWebhookRetry(resource, { retries = 5, delayMs = 5000 } = {}) {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        await this.applyResource(resource);
        return;
      } catch (error) {
        const isWebhookNotReady = /failed calling webhook|context deadline exceeded/i.test(
          error.message,
        );
        if (!isWebhookNotReady || attempt === retries) throw error;
        this.log(`cert-manager webhook not ready yet, retrying (${attempt}/${retries})...`, 'warn');
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }

  async createSelfSignedIssuer() {
    const issuer = {
      apiVersion: 'cert-manager.io/v1',
      kind: 'ClusterIssuer',
      metadata: { name: 'selfsigned-issuer' },
      spec: { selfSigned: {} },
    };
    await this.applyWithWebhookRetry(issuer);
  }

  async createCloudflareApiTokenSecret() {
    await KubernetesHelper.createSecretFromLiteral(
      this.certManagerNamespace,
      this.cloudflareApiTokenSecretName,
      'api-token',
      process.env.CLOUDFLARE_API_TOKEN,
      this.spinner,
    );
  }

  async createLetsEncryptDnsIssuer() {
    const acmeServer = this.letsencryptStaging
      ? 'https://acme-staging-v02.api.letsencrypt.org/directory'
      : 'https://acme-v02.api.letsencrypt.org/directory';

    const dns01 =
      this.letsencryptProvider === 'cloudflare'
        ? {
            cloudflare: {
              apiTokenSecretRef: { name: this.cloudflareApiTokenSecretName, key: 'api-token' },
            },
          }
        : { route53: { region: this.letsencryptRegion } };

    const issuer = {
      apiVersion: 'cert-manager.io/v1',
      kind: 'ClusterIssuer',
      metadata: {
        name: 'letsencrypt-dns',
        labels: { 'app.kubernetes.io/managed-by': 'kgateway-field-kit' },
      },
      spec: {
        acme: {
          server: acmeServer,
          email: this.letsencryptEmail,
          privateKeySecretRef: { name: 'letsencrypt-dns' },
          solvers: [{ dns01 }],
        },
      },
    };
    await this.applyWithWebhookRetry(issuer);
  }

  async cleanup() {
    this.log('Cleaning up cert-manager...', 'info');
    await KubernetesHelper.helm(['uninstall', 'cert-manager', '-n', this.certManagerNamespace], {
      ignoreError: true,
    });
    await KubernetesHelper.kubectl(
      [
        'delete',
        'clusterissuer',
        'selfsigned-issuer',
        'letsencrypt-dns',
        '--ignore-not-found=true',
      ],
      {
        ignoreError: true,
      },
    );
    await KubernetesHelper.kubectl(
      [
        'delete',
        'secret',
        this.cloudflareApiTokenSecretName,
        '-n',
        this.certManagerNamespace,
        '--ignore-not-found=true',
      ],
      { ignoreError: true },
    );
    this.log('cert-manager cleaned up', 'success');
  }
}
