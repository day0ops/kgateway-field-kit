import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { GitOpsRepo } from '../../src/lib/gitops-repo.js';
import yaml from 'js-yaml';

const HTTP_PORT = 8080;
const GRPC_PORT = 9090;

/**
 * Replaces a route's single backend with an Argo Rollouts-managed stable/canary Service pair,
 * live-applying every resource (consistent with every other screen's setup - instant feedback
 * when the presenter enters the screen) AND seeding the identical manifests into the GitOps
 * repo, so the existing kgw-usecases ApplicationSet picks this up as a tracked Application
 * whose first sync is a no-op (live state already matches). From then on, this feature's
 * resources are GitOps-owned - a later `git-push` step mutates the tracked file directly.
 */
export class ProgressiveDeliveryFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.resourceName = config.instanceName;
    this.image = config.image;
    this.routeName = config.routeName;
    this.hostname = config.hostname;
    this.gitopsName = config.gitopsName;
    this.repoURL = config.repoURL;
    this.targetRevision = config.targetRevision || 'main';
  }

  get stableServiceName() {
    return `${this.resourceName}-stable`;
  }

  get canaryServiceName() {
    return `${this.resourceName}-canary`;
  }

  buildRollout() {
    return {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'Rollout',
      metadata: {
        name: this.resourceName,
        namespace: this.namespace,
        labels: { app: this.resourceName },
      },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: this.resourceName } },
        template: {
          metadata: { labels: { app: this.resourceName } },
          spec: {
            containers: [
              {
                name: 'skygate',
                image: this.image,
                ports: [
                  { name: 'http', containerPort: HTTP_PORT },
                  { name: 'grpc', containerPort: GRPC_PORT },
                ],
                env: [
                  { name: 'PORT', value: String(HTTP_PORT) },
                  { name: 'GRPC_PORT', value: String(GRPC_PORT) },
                  { name: 'VERSION', value: 'v1' },
                  { name: 'COLOR', value: 'blue' },
                ],
                livenessProbe: { httpGet: { path: '/healthz', port: 'http' } },
                readinessProbe: { httpGet: { path: '/readyz', port: 'http' } },
              },
            ],
          },
        },
        strategy: {
          canary: {
            stableService: this.stableServiceName,
            canaryService: this.canaryServiceName,
            trafficRouting: {
              plugins: {
                'argoproj-labs/gatewayAPI': {
                  httpRoute: this.routeName,
                  namespace: this.namespace,
                },
              },
            },
            steps: [{ setWeight: 20 }, { pause: {} }, { setWeight: 50 }, { pause: {} }],
          },
        },
      },
    };
  }

  buildStableService() {
    return this.buildService(this.stableServiceName);
  }

  buildCanaryService() {
    return this.buildService(this.canaryServiceName);
  }

  buildService(name) {
    return {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name, namespace: this.namespace },
      spec: {
        selector: { app: this.resourceName },
        ports: [
          { name: 'http', port: HTTP_PORT, targetPort: 'http' },
          { name: 'grpc', port: GRPC_PORT, targetPort: 'grpc' },
        ],
      },
    };
  }

  /** Re-renders the walkthrough's persistent HTTPRoute with two weighted backendRefs instead of one. */
  buildHttpRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();

    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: this.routeName, namespace: this.namespace },
      spec: {
        parentRefs: [
          { name: gatewayRef.name, namespace: gatewayRef.namespace, sectionName: 'https' },
        ],
        // Must match the hostname routing-basic already set on this route - omitting it would
        // let kubectl's server-side apply drop the field when this feature re-applies the
        // same route under its own field-manager.
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [
          {
            backendRefs: [
              { name: this.stableServiceName, port: HTTP_PORT, weight: 100 },
              { name: this.canaryServiceName, port: HTTP_PORT, weight: 0 },
            ],
          },
        ],
      },
    };
  }

  /** @returns {Array<{name: string, required: boolean, description: string}>} */
  envVars() {
    return GitOpsRepo.envVars();
  }

  async deploy() {
    const resources = [
      this.buildRollout(),
      this.buildStableService(),
      this.buildCanaryService(),
      this.buildHttpRoute(),
    ];
    for (const resource of resources) {
      await this.applyResource(resource);
    }
    if (this.dryRun) return;

    const renderedDocs = resources.map(resource => ({
      filename: `${resource.kind.toLowerCase()}-${resource.metadata.name}.yaml`,
      yaml: yaml.dump(resource, { lineWidth: -1, indent: 2 }),
    }));
    await GitOpsRepo.ensureClone(this.repoURL, this.targetRevision);
    await GitOpsRepo.writeUseCase(this.gitopsName, renderedDocs);
    await GitOpsRepo.commitAndPush(`deploy use case: ${this.gitopsName}`);
  }

  /** GitOps-owned from deploy() onward - removal goes through git so ArgoCD prunes the live resources. */
  async cleanup() {
    await GitOpsRepo.ensureClone(this.repoURL, this.targetRevision);
    await GitOpsRepo.removeUseCase(this.gitopsName);
    await GitOpsRepo.commitAndPush(`remove use case: ${this.gitopsName}`);
  }
}
