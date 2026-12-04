import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

const DEFAULT_IMAGE = 'skygate:dev';
const HTTP_PORT = 8080;
const GRPC_PORT = 9090;

/**
 * Renders a skygate Deployment+Service instance (no Helm - pre-rendered for GitOps commit).
 * When `config.hostname` is set, also provisions a dedicated Gateway for this instance and
 * points FeatureManager's gateway ref at it - used by the walkthrough, which needs its own
 * gateway it fully owns (and can tear down), rather than sharing the base install's one with
 * other use cases.
 */
export class SkygateFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.resourceName = config.instanceName || name;
    this.version = config.version || 'v1';
    this.color = config.color || 'blue';
    this.image = config.image || DEFAULT_IMAGE;
    this.httpPort = config.httpPort || HTTP_PORT;
    this.grpcPort = config.grpcPort || GRPC_PORT;
    this.chaosEnabled = config.chaosEnabled === true;
    this.hostname = config.hostname;
    this.gatewayName = config.gatewayName || `${this.resourceName}-gateway`;
  }

  /** Builds the skygate Deployment object (not applied directly - always rendered to YAML). */
  buildDeployment() {
    return {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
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
                imagePullPolicy: 'Always',
                ports: [
                  { name: 'http', containerPort: this.httpPort },
                  { name: 'grpc', containerPort: this.grpcPort },
                ],
                env: [
                  { name: 'PORT', value: String(this.httpPort) },
                  { name: 'GRPC_PORT', value: String(this.grpcPort) },
                  { name: 'VERSION', value: this.version },
                  { name: 'COLOR', value: this.color },
                  { name: 'CHAOS_PANIC_ENABLED', value: String(this.chaosEnabled) },
                ],
                livenessProbe: { httpGet: { path: '/healthz', port: 'http' } },
                readinessProbe: { httpGet: { path: '/readyz', port: 'http' } },
              },
            ],
          },
        },
      },
    };
  }

  /** Builds the skygate Service object, exposing both the HTTP and gRPC ports by name. */
  buildService() {
    return {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: {
        name: this.resourceName,
        namespace: this.namespace,
        labels: { app: this.resourceName },
      },
      spec: {
        selector: { app: this.resourceName },
        ports: [
          { name: 'http', port: this.httpPort, targetPort: 'http' },
          { name: 'grpc', port: this.grpcPort, targetPort: 'grpc' },
        ],
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildDeployment());
    await this.applyResource(this.buildService());
    if (!this.hostname) return;

    if (this.dryRun) {
      this.renderResource(
        DedicatedGateway.build({
          name: this.gatewayName,
          namespace: this.namespace,
          hostname: this.hostname,
          includeHttpListener: true,
        }),
      );
    } else {
      await DedicatedGateway.install({
        name: this.gatewayName,
        namespace: this.namespace,
        hostname: this.hostname,
        label: 'skygate',
        includeHttpListener: true,
        spinner: this.spinner,
      });
    }
    // Set in dry-run too, so rendered routes that follow attach to this Gateway, as they do live.
    FeatureManager.setGatewayRef({ name: this.gatewayName, namespace: this.namespace });
  }

  /** The backend, then (when it has one) its dedicated Gateway and that Gateway's TLS cert. */
  cleanupTargets() {
    const targets = [
      { kind: 'Deployment', name: this.resourceName },
      { kind: 'Service', name: this.resourceName },
    ];
    if (this.hostname)
      targets.push(
        ...DedicatedGateway.cleanupTargets({
          name: this.gatewayName,
          hostname: this.hostname,
          force: this.force,
        }),
      );
    return targets.map(target => ({ ...target, namespace: this.namespace }));
  }

  async cleanup() {
    await this.deleteCleanupTargets();
  }
}
