import { Feature } from '../../src/lib/feature.js';

const KGATEWAY_NAMESPACE = 'kgateway-system';
const PORTAL_WEB_SERVICE_NAME = 'portal-dev-portal';
const PORTAL_WEB_SERVICE_PORT = 8080;
const DEFAULT_TARGET_ROUTE = 'portal-api-public';
const DEFAULT_API_KEY_HEADER = 'api-key';

/**
 * Makes a self-service-generated Portal API key actually gate traffic - new CRD family
 * (extauth.solo.io) with no precedent elsewhere in this repo; treat as docs-confirmed
 * but not yet live-cluster-confirmed (see the design spec's risk note).
 */
export class PortalApiKeyAuthFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.targetRouteName = config.targetRouteName || DEFAULT_TARGET_ROUTE;
    this.apiKeyHeader = config.apiKeyHeader || DEFAULT_API_KEY_HEADER;
  }

  buildAuthConfig() {
    return {
      apiVersion: 'extauth.solo.io/v1',
      kind: 'AuthConfig',
      metadata: { name: 'portal-api-key-auth', namespace: this.namespace },
      spec: {
        configs: [
          {
            name: 'portalApiKeyAuth',
            portalAuth: {
              url: `http://${PORTAL_WEB_SERVICE_NAME}.${KGATEWAY_NAMESPACE}.svc.cluster.local:${PORTAL_WEB_SERVICE_PORT}`,
              apiKey: { header: this.apiKeyHeader },
            },
          },
        ],
      },
    };
  }

  buildTrafficPolicy() {
    return {
      apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
      kind: 'EnterpriseKgatewayTrafficPolicy',
      metadata: { name: 'portal-api-key-auth', namespace: this.namespace },
      spec: {
        targetRefs: [
          { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: this.targetRouteName },
        ],
        entExtAuth: { authConfigRef: { name: 'portal-api-key-auth' } },
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildAuthConfig());
    await this.applyResource(this.buildTrafficPolicy());
  }

  async cleanup() {
    await this.deleteResource('EnterpriseKgatewayTrafficPolicy', 'portal-api-key-auth');
    await this.deleteResource('AuthConfig', 'portal-api-key-auth');
  }
}
