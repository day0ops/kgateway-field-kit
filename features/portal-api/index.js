import { Feature, FeatureManager } from '../../src/lib/feature.js';

const HTTP_PORT = 8080;
const KGATEWAY_NAMESPACE = 'kgateway-system';

/** Publishes skygate's REST surface as a Developer Portal API product. */
export class PortalApiFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.backendName = config.backendName || 'skygate';
    this.hostname = config.hostname;
    this.portalOrigin = config.portalOrigin;
  }

  buildHttpRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();

    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'portal-api-public', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [{ backendRefs: [{ name: this.backendName, port: HTTP_PORT }] }],
      },
    };
  }

  /** skygate serves its own OpenAPI spec live at this path - fetched directly by the portal controller. */
  buildApiDoc() {
    return {
      apiVersion: 'portal.solo.io/v1alpha1',
      kind: 'ApiDoc',
      metadata: { name: 'skygate-openapi', namespace: this.namespace },
      spec: {
        source: {
          kube: {
            path: '/v1/openapi.yaml',
            targetRef: { name: this.backendName, port: HTTP_PORT },
          },
        },
      },
    };
  }

  buildApiProduct() {
    return {
      apiVersion: 'portal.solo.io/v1alpha1',
      kind: 'ApiProduct',
      metadata: { name: 'portal-api-product', namespace: this.namespace },
      spec: {
        id: 'skygate-flights',
        displayName: 'Skygate Flight Operations API',
        customMetadata: { imageURL: '/images/flight-operations.webp' },
        versions: [
          {
            name: 'v1',
            targetRefs: [
              {
                group: 'gateway.networking.k8s.io',
                kind: 'HTTPRoute',
                name: 'portal-api-public',
                apiDocSelectors: [{ name: 'skygate-openapi', namespace: this.namespace }],
              },
            ],
          },
        ],
      },
    };
  }

  /** Authorizes the platform Portal (kgateway-system) to reference this use case's ApiProduct. */
  buildReferenceGrant() {
    return {
      apiVersion: 'gateway.networking.k8s.io/v1beta1',
      kind: 'ReferenceGrant',
      metadata: { name: 'portal-api-product-access', namespace: this.namespace },
      spec: {
        from: [{ group: 'portal.solo.io', kind: 'Portal', namespace: KGATEWAY_NAMESPACE }],
        to: [{ group: 'portal.solo.io', kind: 'ApiProduct', name: 'portal-api-product' }],
      },
    };
  }

  /**
   * The Portal's own UI (Swagger "Try it out") runs in the browser from the Portal's own
   * origin and calls skygate directly on its own hostname - a different origin, so without
   * this the browser blocks the response with a CORS error even though curl works fine.
   * allowCredentials is required too: the Portal's embedded Swagger client sends its fetch
   * calls with credentials: 'include' (it reuses the same wrapper as the Portal's own
   * session-cookie calls), and a browser rejects a credentialed request's response outright
   * unless Access-Control-Allow-Credentials is explicitly true - a literal allowOrigins
   * entry (never '*') is required alongside it, which this already uses.
   */
  buildCorsTrafficPolicy() {
    return {
      apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
      kind: 'EnterpriseKgatewayTrafficPolicy',
      metadata: { name: 'portal-api-cors', namespace: this.namespace },
      spec: {
        targetRefs: [
          { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'portal-api-public' },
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
    await this.applyResource(this.buildHttpRoute());
    await this.applyResource(this.buildApiDoc());
    await this.applyResource(this.buildApiProduct());
    await this.applyResource(this.buildReferenceGrant());
    if (this.portalOrigin) await this.applyResource(this.buildCorsTrafficPolicy());
  }

  async cleanup() {
    if (this.portalOrigin)
      await this.deleteResource('EnterpriseKgatewayTrafficPolicy', 'portal-api-cors');
    await this.deleteResource('ApiProduct', 'portal-api-product');
    await this.deleteResource('ApiDoc', 'skygate-openapi');
    await this.deleteResource('HTTPRoute', 'portal-api-public');
    await this.deleteResource('ReferenceGrant', 'portal-api-product-access');
  }
}
