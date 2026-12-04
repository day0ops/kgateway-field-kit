import { Feature, FeatureManager } from '../../src/lib/feature.js';

const BACKEND_PORT = 8080;

/** Builds a weighted-split HTTPRoute across two or more skygate instances. */
export class RoutingCanaryFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.hostname = config.hostname;
    this.backends = config.backends || [];
  }

  /** Builds the HTTPRoute object with weighted backendRefs - plain Gateway API, no kgateway CRD. */
  buildHttpRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();

    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'routing-canary', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [
          {
            backendRefs: this.backends.map(b => ({
              name: b.name,
              port: BACKEND_PORT,
              weight: b.weight,
            })),
          },
        ],
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildHttpRoute());
  }

  async cleanup() {
    await this.deleteResource('HTTPRoute', 'routing-canary');
  }
}
