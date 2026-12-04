import { Feature } from '../../src/lib/feature.js';
import { KubernetesHelper, CommandRunner } from '../../src/lib/common.js';

const EXTERNAL_DNS_VERSION = '1.23.0';

/**
 * Installs external-dns for automatic DNS record management (route53, zero
 * credentials via the EKS worker node's IAM policy, or cloudflare for local/BYO
 * clusters via CLOUDFLARE_API_TOKEN).
 */
export class ExternalDnsFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.version = config.version || EXTERNAL_DNS_VERSION;
    this.provider = config.provider || 'route53';
    this.domainFilter = config.domainFilter;
    this.region = config.region || 'us-east-1';
    this.txtOwnerId = config.txtOwnerId || 'kgateway-field-kit';
    this.namespace = config.namespace || 'external-dns';
    this.cloudflareProxied = config.proxied === true;
    this.cloudflareApiTokenSecretName = 'external-dns-cloudflare-api-token';
  }

  validate() {
    if (!['route53', 'cloudflare'].includes(this.provider)) {
      throw new Error(
        `DNS provider '${this.provider}' not yet supported. Supported: route53, cloudflare.`,
      );
    }
    if (this.provider === 'cloudflare' && !process.env.CLOUDFLARE_API_TOKEN) {
      throw new Error(
        'external-dns: CLOUDFLARE_API_TOKEN environment variable is required for provider=cloudflare',
      );
    }
    if (!this.domainFilter) {
      throw new Error('external-dns requires domainFilter configuration');
    }
    return true;
  }

  async deploy() {
    this.log('Installing external-dns...', 'info');

    await KubernetesHelper.ensureNamespace(this.namespace, this.spinner);

    if (this.provider === 'cloudflare') {
      await KubernetesHelper.createSecretFromLiteral(
        this.namespace,
        this.cloudflareApiTokenSecretName,
        'api-token',
        process.env.CLOUDFLARE_API_TOKEN,
        this.spinner,
      );
    }

    await CommandRunner.run(
      'helm',
      ['repo', 'add', 'external-dns', 'https://kubernetes-sigs.github.io/external-dns/'],
      {
        ignoreError: true,
      },
    );
    await CommandRunner.run('helm', ['repo', 'update', 'external-dns'], { ignoreError: true });

    const helmArgs = [
      'upgrade',
      '-i',
      'external-dns',
      'external-dns/external-dns',
      '-n',
      this.namespace,
      '--version',
      this.version,
      '--create-namespace',
      '--wait',
      '--set',
      `domainFilters[0]=${this.domainFilter}`,
      '--set',
      `txtOwnerId=${this.txtOwnerId}`,
      '--set',
      'policy=sync',
      '--set',
      'sources[0]=service',
      '--set',
      'sources[1]=ingress',
      '--set',
      `provider.name=${this.provider}`,
    ];

    if (this.provider === 'cloudflare') {
      helmArgs.push(
        '--set',
        `env[0].name=CF_API_TOKEN`,
        '--set',
        `env[0].valueFrom.secretKeyRef.name=${this.cloudflareApiTokenSecretName}`,
        '--set',
        'env[0].valueFrom.secretKeyRef.key=api-token',
      );
      // --cloudflare-proxied is a negatable switch (--[no-]cloudflare-proxied), not a
      // --flag=value option - only pass it when enabling, matching the binary's own default.
      if (this.cloudflareProxied) {
        helmArgs.push('--set', 'extraArgs[0]=--cloudflare-proxied');
      }
    } else {
      helmArgs.push('--set', `aws.region=${this.region}`);
    }

    await KubernetesHelper.helm(helmArgs);
    await KubernetesHelper.waitForDeployment(this.namespace, 'external-dns', 300, this.spinner);

    this.log('external-dns installed successfully', 'success');
  }

  async cleanup() {
    this.log('Cleaning up external-dns...', 'info');
    await KubernetesHelper.helm(['uninstall', 'external-dns', '-n', this.namespace], {
      ignoreError: true,
    });
    await KubernetesHelper.kubectl(
      [
        'delete',
        'secret',
        this.cloudflareApiTokenSecretName,
        '-n',
        this.namespace,
        '--ignore-not-found=true',
      ],
      { ignoreError: true },
    );
    this.log('external-dns cleaned up', 'success');
  }
}
