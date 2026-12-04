import { Feature } from '../../src/lib/feature.js';

const KGATEWAY_NAMESPACE = 'kgateway-system';
const GRPC_PORT = 9090;

const OPENAPI_FRAGMENT = `openapi: 3.0.3
info:
  title: Skygate Flight Lookup API
  description: GetFlightStatus, exposed as REST via kgateway's gRPC-JSON transcoder - no native REST handler behind it.
  version: v1
paths:
  /v1/lookup/{flight_id}/status:
    get:
      operationId: getFlightStatus
      parameters:
        - name: flight_id
          in: path
          required: true
          schema:
            type: string
      responses:
        '200':
          description: Flight status
          content:
            application/json:
              schema:
                type: object
                properties:
                  flight_id:
                    type: string
                  status:
                    type: string
                  delay_minutes:
                    type: integer
`;

/**
 * Publishes skygate's transcoded gRPC surface (features/routing-transcoding) as a second
 * Portal ApiProduct - the Portal has no native gRPC catalog, so this catalogs the REST
 * surface kgateway's gRPC-JSON transcoder produces, honestly labeled as such.
 */
export class PortalGrpcCatalogFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.backendName = config.backendName || 'skygate';
  }

  /** servedBy must match routing-transcoding's own HTTPRoute backendRef so the Portal can resolve this doc to the route that actually serves it. */
  buildApiDoc() {
    return {
      apiVersion: 'portal.solo.io/v1alpha1',
      kind: 'ApiDoc',
      metadata: { name: 'skygate-flight-lookup-openapi', namespace: this.namespace },
      spec: {
        source: { manual: { content: OPENAPI_FRAGMENT } },
        servedBy: { name: this.backendName, port: GRPC_PORT },
      },
    };
  }

  buildApiProduct() {
    return {
      apiVersion: 'portal.solo.io/v1alpha1',
      kind: 'ApiProduct',
      metadata: { name: 'portal-grpc-catalog-product', namespace: this.namespace },
      spec: {
        id: 'skygate-flight-lookup',
        displayName: 'Skygate Flight Lookup API (via gRPC transcoding)',
        customMetadata: { imageURL: '/images/flight-lookup.webp' },
        versions: [
          {
            name: 'v1',
            targetRefs: [
              {
                group: 'gateway.networking.k8s.io',
                kind: 'HTTPRoute',
                name: 'routing-transcoding',
                apiDocSelectors: [
                  { name: 'skygate-flight-lookup-openapi', namespace: this.namespace },
                ],
              },
            ],
          },
        ],
      },
    };
  }

  /** A second, distinctly-named grant - portal-api already has its own for its own ApiProduct. */
  buildReferenceGrant() {
    return {
      apiVersion: 'gateway.networking.k8s.io/v1beta1',
      kind: 'ReferenceGrant',
      metadata: { name: 'portal-grpc-catalog-product-access', namespace: this.namespace },
      spec: {
        from: [{ group: 'portal.solo.io', kind: 'Portal', namespace: KGATEWAY_NAMESPACE }],
        to: [{ group: 'portal.solo.io', kind: 'ApiProduct', name: 'portal-grpc-catalog-product' }],
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildApiDoc());
    await this.applyResource(this.buildApiProduct());
    await this.applyResource(this.buildReferenceGrant());
  }

  async cleanup() {
    await this.deleteResource('ApiProduct', 'portal-grpc-catalog-product');
    await this.deleteResource('ApiDoc', 'skygate-flight-lookup-openapi');
    await this.deleteResource('ReferenceGrant', 'portal-grpc-catalog-product-access');
  }
}
