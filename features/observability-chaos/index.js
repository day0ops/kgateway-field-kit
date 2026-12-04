import { Feature, FeatureManager } from '../../src/lib/feature.js';

const HTTP_PORT = 8080;

/** Builds a retry+circuit-breaker policy pair and a PodMonitor for the chaos/resiliency demo. */
export class ObservabilityChaosFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.backendName = config.backendName || 'skygate';
    this.hostname = config.hostname;
  }

  buildHttpRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();

    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'observability-chaos', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [
          {
            backendRefs: [{ name: this.backendName, port: HTTP_PORT }],
            retry: { attempts: 3, backoff: '1s' },
          },
        ],
      },
    };
  }

  // group: '' is required (not omittable) by the BackendConfigPolicy CRD's structural
  // schema for a core-API Service targetRef - it's a required field, just one whose
  // valid value here happens to be the empty string.
  buildBackendConfigPolicy() {
    return {
      apiVersion: 'gateway.kgateway.dev/v1alpha1',
      kind: 'BackendConfigPolicy',
      metadata: { name: 'observability-chaos-cb', namespace: this.namespace },
      spec: {
        targetRefs: [{ group: '', name: this.backendName, kind: 'Service' }],
        circuitBreakers: {
          maxConnections: 50,
          maxPendingRequests: 50,
          maxRequests: 50,
          maxRetries: 3,
        },
      },
    };
  }

  buildPodMonitor() {
    return {
      apiVersion: 'monitoring.coreos.com/v1',
      kind: 'PodMonitor',
      metadata: { name: 'observability-chaos-skygate', namespace: this.namespace },
      spec: {
        selector: { matchLabels: { app: this.backendName } },
        podMetricsEndpoints: [{ port: 'http', path: '/metrics' }],
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildHttpRoute());
    await this.applyResource(this.buildBackendConfigPolicy());
    await this.applyResource(this.buildPodMonitor());
  }

  async cleanup() {
    await this.deleteResource('HTTPRoute', 'observability-chaos');
    await this.deleteResource('BackendConfigPolicy', 'observability-chaos-cb');
    await this.deleteResource('PodMonitor', 'observability-chaos-skygate');
  }
}
