import bcrypt from 'bcryptjs';
import { Feature } from '../../src/lib/feature.js';
import { KubernetesHelper, CommandRunner } from '../../src/lib/common.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

const ARGOCD_CHART_VERSION = '10.20.12';
const ARGOCD_GATEWAY_NAME = 'argocd-gateway';

/** Installs ArgoCD and bootstraps the use-case ApplicationSet, fronted through its own TLS Gateway. */
export class ArgoCdFeature extends Feature {
  static REQUIRES_GATEWAY = true;

  constructor(name, config) {
    super(name, config);
    this.namespace = config.namespace || 'argocd';
    this.chartVersion = config.version || ARGOCD_CHART_VERSION;
    this.hostname = config.hostname;
    this.gitops = config.gitops || {};
    this.adminPassword = process.env.ARGOCD_ADMIN_PASSWORD || '';
  }

  validate() {
    if (!this.adminPassword) {
      throw new Error(
        'argocd requires the following environment variable(s) to be set: ARGOCD_ADMIN_PASSWORD.',
      );
    }
    return true;
  }

  /** argo-cd's chart expects a bcrypt hash, not the plaintext password - see configs.secret.argocdServerAdminPassword. */
  buildAdminPasswordHelmArgs() {
    const hash = bcrypt.hashSync(this.adminPassword, 10);
    return [
      '--set-string',
      `configs.secret.argocdServerAdminPassword=${hash}`,
      '--set-string',
      `configs.secret.argocdServerAdminPasswordMtime=${new Date().toISOString()}`,
    ];
  }

  /** Builds the git-directory-generator ApplicationSet watching the use-case tree. */
  buildApplicationSet() {
    const repoURL = this.gitops.repoURL;
    const targetRevision = this.gitops.targetRevision || 'main';
    const basePath = this.gitops.basePath || 'usecases';

    return {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'ApplicationSet',
      metadata: { name: 'kgw-usecases', namespace: this.namespace },
      spec: {
        generators: [
          {
            git: {
              repoURL,
              revision: targetRevision,
              directories: [{ path: `${basePath}/*` }],
            },
          },
        ],
        template: {
          metadata: {
            name: '{{path.basename}}',
            // Without this, deleting a use case's directory from git deletes the generated
            // Application outright instead of cascading - ArgoCD never prunes the resources
            // it owned, orphaning them in the cluster.
            finalizers: ['resources-finalizer.argocd.argoproj.io'],
          },
          spec: {
            project: 'default',
            source: { repoURL, targetRevision, path: `${basePath}/{{path.basename}}` },
            destination: {
              server: 'https://kubernetes.default.svc',
              namespace: '{{path.basename}}',
            },
            syncPolicy: {
              automated: { prune: true, selfHeal: true },
              syncOptions: ['CreateNamespace=true'],
            },
          },
        },
      },
    };
  }

  /** Builds the HTTPRoute fronting argocd-server (plain HTTP, kgateway terminates TLS). */
  buildHttpRoute(gatewayRef) {
    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'argocd-server', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [{ backendRefs: [{ name: 'argocd-server', namespace: this.namespace, port: 80 }] }],
      },
    };
  }

  async deploy() {
    this.log('Installing ArgoCD...', 'info');

    await CommandRunner.run(
      'helm',
      ['repo', 'add', 'argo', 'https://argoproj.github.io/argo-helm'],
      {
        ignoreError: true,
      },
    );
    await CommandRunner.run('helm', ['repo', 'update', 'argo'], { ignoreError: true });

    await KubernetesHelper.helm([
      'upgrade',
      '-i',
      'argocd',
      'argo/argo-cd',
      '-n',
      this.namespace,
      '--version',
      this.chartVersion,
      '--create-namespace',
      '--set-string',
      'configs.params.server\\.insecure=true',
      ...this.buildAdminPasswordHelmArgs(),
      '--wait',
      '--timeout',
      '5m',
    ]);

    await KubernetesHelper.waitForDeployment(this.namespace, 'argocd-server', 300, this.spinner);

    await this.applyResource(this.buildApplicationSet());

    if (this.hostname) {
      await DedicatedGateway.install({
        name: ARGOCD_GATEWAY_NAME,
        namespace: this.namespace,
        hostname: this.hostname,
        label: 'ArgoCD',
        spinner: this.spinner,
      });
      await this.applyResource(
        this.buildHttpRoute({ name: ARGOCD_GATEWAY_NAME, namespace: this.namespace }),
      );
    }

    this.log('ArgoCD installed and ApplicationSet bootstrapped', 'success');
  }

  async cleanup() {
    this.log('Cleaning up ArgoCD...', 'info');
    await this.deleteResource('HTTPRoute', 'argocd-server');
    await DedicatedGateway.cleanup({ name: ARGOCD_GATEWAY_NAME, namespace: this.namespace });
    await this.deleteResource('ApplicationSet', 'kgw-usecases');
    await KubernetesHelper.helm(['uninstall', 'argocd', '-n', this.namespace], {
      ignoreError: true,
    });
    this.log('ArgoCD cleaned up', 'success');
  }
}
