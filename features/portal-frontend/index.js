import { Feature, FeatureManager } from '../../src/lib/feature.js';

const HTTP_PORT = 4000;
const DEFAULT_REALM = 'kgateway-demo';
const DEFAULT_COMPANY_NAME = 'Skygate';

/** Deploys the skygate-branded Developer Portal frontend (github.com/day0ops/skygate-dev-portal), PKCE-only. */
export class PortalFrontendFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.image = config.image;
    this.hostname = config.hostname;
    this.clientId = config.clientId;
    this.keycloakBaseUrl = config.keycloakBaseUrl;
    this.realm = config.realm || DEFAULT_REALM;
    this.companyName = config.companyName || DEFAULT_COMPANY_NAME;
  }

  get authEndpoint() {
    return `${this.keycloakBaseUrl}/realms/${this.realm}/protocol/openid-connect/auth`;
  }

  get tokenEndpoint() {
    return `${this.keycloakBaseUrl}/realms/${this.realm}/protocol/openid-connect/token`;
  }

  get logoutEndpoint() {
    return `${this.keycloakBaseUrl}/realms/${this.realm}/protocol/openid-connect/logout`;
  }

  buildDeployment() {
    return {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: {
        name: 'portal-frontend',
        namespace: this.namespace,
        labels: { app: 'portal-frontend' },
      },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: 'portal-frontend' } },
        template: {
          metadata: { labels: { app: 'portal-frontend' } },
          spec: {
            containers: [
              {
                name: 'portal-frontend',
                image: this.image,
                imagePullPolicy: 'Always',
                ports: [{ name: 'http', containerPort: HTTP_PORT }],
                env: [
                  { name: 'VITE_PORTAL_SERVER_URL', value: '/v1' },
                  { name: 'VITE_CLIENT_ID', value: this.clientId },
                  { name: 'VITE_AUTH_ENDPOINT', value: this.authEndpoint },
                  { name: 'VITE_TOKEN_ENDPOINT', value: this.tokenEndpoint },
                  { name: 'VITE_LOGOUT_ENDPOINT', value: this.logoutEndpoint },
                  { name: 'VITE_COMPANY_NAME', value: this.companyName },
                  { name: 'VITE_DEFAULT_APP_AUTH', value: 'OAUTH,API_KEY,API_KEY_CLIENT_ID' },
                ],
              },
            ],
          },
        },
      },
    };
  }

  buildService() {
    return {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: {
        name: 'portal-frontend',
        namespace: this.namespace,
        labels: { app: 'portal-frontend' },
      },
      spec: {
        selector: { app: 'portal-frontend' },
        ports: [{ name: 'http', port: HTTP_PORT, targetPort: 'http' }],
      },
    };
  }

  /** Parents to the shared demo Gateway (FeatureManager.getGatewayRef()), same as every other
   * use-case feature. Shares its hostname with the dev-portal addon's own /v1 HTTPRoute (see
   * addons/dev-portal's buildHttpRoute) - path-match precedence (/v1 vs this route's /) lets
   * both coexist, so the dashboard's relative VITE_PORTAL_SERVER_URL stays same-origin. */
  buildHttpRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();
    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'portal-frontend', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [
          {
            matches: [{ path: { type: 'PathPrefix', value: '/' } }],
            backendRefs: [{ name: 'portal-frontend', port: HTTP_PORT }],
          },
        ],
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildDeployment());
    await this.applyResource(this.buildService());
    await this.applyResource(this.buildHttpRoute());
  }

  async cleanup() {
    await this.deleteResource('HTTPRoute', 'portal-frontend');
    await this.deleteResource('Service', 'portal-frontend');
    await this.deleteResource('Deployment', 'portal-frontend');
  }
}
