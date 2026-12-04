import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { Feature, FeatureManager } from '../../src/lib/feature.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DESCRIPTOR_PATH = join(__dirname, 'flight-lookup.descriptor');
const GRPC_PORT = 9090;
const LOOKUP_SERVICE = 'skygate.lookup.v1.FlightLookupService';

/** Exposes skygate's FlightLookupService.GetFlightStatus as REST via kgateway's gRPC-JSON transcoder - zero native REST handler behind it. */
export class RoutingTranscodingFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.backendName = config.backendName || 'skygate';
    this.hostname = config.hostname;
    this.descriptorPath = config.descriptorPath || DEFAULT_DESCRIPTOR_PATH;
    this.portalOrigin = config.portalOrigin;
  }

  /** @returns {string} the compiled proto descriptor set, base64-encoded for a ConfigMap's binaryData */
  loadDescriptorBase64() {
    return readFileSync(this.descriptorPath).toString('base64');
  }

  buildConfigMap() {
    return {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: 'skygate-proto-descriptor', namespace: this.namespace },
      binaryData: { descriptor: this.loadDescriptorBase64() },
    };
  }

  /** Routes /v1/lookup/* to skygate's gRPC port - the transcoder filter translates REST into gRPC before forwarding. */
  buildHttpRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();

    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'routing-transcoding', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [
          {
            matches: [{ path: { type: 'PathPrefix', value: '/v1/lookup' } }],
            backendRefs: [{ name: this.backendName, port: GRPC_PORT }],
          },
        ],
      },
    };
  }

  buildTrafficPolicy() {
    return {
      apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
      kind: 'EnterpriseKgatewayTrafficPolicy',
      metadata: { name: 'routing-transcoding-policy', namespace: this.namespace },
      spec: {
        targetRefs: [
          { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'routing-transcoding' },
        ],
        entGrpcJsonTranscoder: {
          protoDescriptorConfigMap: { name: 'skygate-proto-descriptor', key: 'descriptor' },
          services: [LOOKUP_SERVICE],
          autoMapping: true,
          convertGrpcStatus: true,
        },
      },
    };
  }

  /**
   * Same cross-origin gap as PortalApiFeature's REST surface: the Portal's Swagger UI calls
   * this transcoded route directly from the browser, on a different origin than the Portal
   * itself. Only built when a portal is actually fronting this route (see portal-api.yaml) -
   * the standalone routing-transcoding usecase has no portal origin to allow.
   */
  buildCorsTrafficPolicy() {
    return {
      apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
      kind: 'EnterpriseKgatewayTrafficPolicy',
      metadata: { name: 'routing-transcoding-cors', namespace: this.namespace },
      spec: {
        targetRefs: [
          { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'routing-transcoding' },
        ],
        cors: {
          allowOrigins: [this.portalOrigin],
          allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
          allowHeaders: ['content-type', 'authorization', 'api-key'],
          allowCredentials: true,
          maxAge: 86400,
        },
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildConfigMap());
    await this.applyResource(this.buildHttpRoute());
    await this.applyResource(this.buildTrafficPolicy());
    if (this.portalOrigin) await this.applyResource(this.buildCorsTrafficPolicy());
  }

  async cleanup() {
    if (this.portalOrigin)
      await this.deleteResource('EnterpriseKgatewayTrafficPolicy', 'routing-transcoding-cors');
    await this.deleteResource('EnterpriseKgatewayTrafficPolicy', 'routing-transcoding-policy');
    await this.deleteResource('HTTPRoute', 'routing-transcoding');
    await this.deleteResource('ConfigMap', 'skygate-proto-descriptor');
  }
}
