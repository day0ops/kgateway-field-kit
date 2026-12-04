import { Feature, FeatureManager } from '../../src/lib/feature.js';

const HTTP_PORT = 8080;
const GRPC_PORT = 9090;
const FLIGHT_OPS_SERVICE = 'skygate.ops.v1.FlightOpsService';

/** Builds a native GRPCRoute to skygate's FlightOpsService plus a header/path HTTPRoute, same backend. */
export class RoutingGrpcFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.backendName = config.backendName || 'skygate';
    this.hostname = config.hostname;
  }

  /** Routes gRPC traffic for FlightOpsService's method to the skygate backend's gRPC port. */
  buildGrpcRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();

    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'GRPCRoute',
      metadata: { name: 'routing-grpc', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        rules: [
          {
            matches: [{ method: { service: FLIGHT_OPS_SERVICE } }],
            backendRefs: [{ name: this.backendName, port: GRPC_PORT }],
          },
        ],
      },
    };
  }

  /** Routes a /v1 path-prefix (and an explicit demo header) to the same backend's HTTP port. */
  buildHttpRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();

    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'routing-grpc-http', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [
          {
            matches: [
              {
                path: { type: 'PathPrefix', value: '/v1' },
                headers: [{ name: 'x-demo-variant', value: 'path-routing' }],
              },
            ],
            backendRefs: [{ name: this.backendName, port: HTTP_PORT }],
          },
        ],
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildGrpcRoute());
    await this.applyResource(this.buildHttpRoute());
  }

  async cleanup() {
    await this.deleteResource('GRPCRoute', 'routing-grpc');
    await this.deleteResource('HTTPRoute', 'routing-grpc-http');
  }
}
