import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

const BACKEND_PORT = 8080;

/**
 * A bare, single-backend HTTPRoute parented to one named Gateway listener
 * section. Re-deploying with a different listenerName (e.g. 'http' ->
 * 'https') updates the same-named route in place, rather than creating a
 * second route - this is how the walkthrough's HTTP-to-TLS screen
 * transition works. Set `gatewayContext: false` when the parent Gateway is
 * not the dual-listener shape `renderGatewayContext()` describes.
 */
export class RoutingBasicFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.hostname = config.hostname;
    this.backendName = config.backendName;
    this.listenerName = config.listenerName || 'http';
    this.routeName = config.routeName || 'routing-basic';
    this.gatewayContext = config.gatewayContext !== false;
  }

  /** @throws {Error} if config.backendName is missing */
  validate() {
    if (!this.backendName) {
      throw new Error('routing-basic requires config.backendName');
    }
    return true;
  }

  buildHttpRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();

    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: this.routeName, namespace: this.namespace },
      spec: {
        parentRefs: [
          {
            name: gatewayRef.name,
            namespace: gatewayRef.namespace,
            sectionName: this.listenerName,
          },
        ],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [{ backendRefs: [{ name: this.backendName, port: BACKEND_PORT }] }],
      },
    };
  }

  /**
   * Renders the parent Gateway for display only - routing-basic doesn't own its lifecycle
   * (it's provisioned once by `kgwfk base install`), but showing it alongside the HTTPRoute
   * gives the walkthrough's "Applied Configuration" panel the full routing picture. Always
   * shown with both listeners: this feature exists for the walkthrough's HTTP-to-TLS screen
   * transition, which requires a dual-listener Gateway throughout.
   */
  renderGatewayContext() {
    const gatewayRef = FeatureManager.getGatewayRef();
    this.renderResource(
      DedicatedGateway.build({
        name: gatewayRef.name,
        namespace: gatewayRef.namespace,
        hostname: this.hostname,
        includeHttpListener: true,
      }),
    );
  }

  async deploy() {
    if (this.gatewayContext) this.renderGatewayContext();
    await this.applyResource(this.buildHttpRoute());
  }

  /** Only the HTTPRoute - the Gateway rendered as context is never this feature's to delete. */
  cleanupTargets() {
    return [{ kind: 'HTTPRoute', name: this.routeName, namespace: this.namespace }];
  }

  async cleanup() {
    await this.deleteCleanupTargets();
  }
}
