import { test, expect, describe, beforeEach } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { PortalFrontendFeature } from '../../features/portal-frontend/index.js';

beforeEach(() => {
  FeatureManager.setGatewayRef({ name: 'skygate-gateway', namespace: 'kgateway-system' });
});

describe('PortalFrontendFeature defaults', () => {
  test('defaults the realm and company name', () => {
    const feature = new PortalFrontendFeature('portal-frontend', {});
    expect(feature.realm).toBe('kgateway-demo');
    expect(feature.companyName).toBe('Skygate');
  });
});

describe('PortalFrontendFeature Keycloak endpoints', () => {
  test('computes the auth/token/logout endpoints from keycloakBaseUrl and realm', () => {
    const feature = new PortalFrontendFeature('portal-frontend', {
      keycloakBaseUrl: 'https://keycloak.example.com',
    });
    expect(feature.authEndpoint).toBe(
      'https://keycloak.example.com/realms/kgateway-demo/protocol/openid-connect/auth',
    );
    expect(feature.tokenEndpoint).toBe(
      'https://keycloak.example.com/realms/kgateway-demo/protocol/openid-connect/token',
    );
    expect(feature.logoutEndpoint).toBe(
      'https://keycloak.example.com/realms/kgateway-demo/protocol/openid-connect/logout',
    );
  });
});

describe('PortalFrontendFeature.buildDeployment', () => {
  test('sets the PKCE VITE_* env vars and the configured image', () => {
    const feature = new PortalFrontendFeature('portal-frontend', {
      image: 'registry.example.com/skygate-portal:v0.1.0',
      clientId: 'skygate-portal',
      keycloakBaseUrl: 'https://keycloak.example.com',
    });
    const deployment = feature.buildDeployment();
    expect(deployment.kind).toBe('Deployment');
    const container = deployment.spec.template.spec.containers[0];
    expect(container.image).toBe('registry.example.com/skygate-portal:v0.1.0');
    expect(container.imagePullPolicy).toBe('Always');
    expect(container.ports).toEqual([{ name: 'http', containerPort: 4000 }]);
    const env = Object.fromEntries(container.env.map(e => [e.name, e.value]));
    expect(env.VITE_PORTAL_SERVER_URL).toBe('/v1');
    expect(env.VITE_CLIENT_ID).toBe('skygate-portal');
    expect(env.VITE_AUTH_ENDPOINT).toBe(
      'https://keycloak.example.com/realms/kgateway-demo/protocol/openid-connect/auth',
    );
    expect(env.VITE_TOKEN_ENDPOINT).toBe(
      'https://keycloak.example.com/realms/kgateway-demo/protocol/openid-connect/token',
    );
    expect(env.VITE_LOGOUT_ENDPOINT).toBe(
      'https://keycloak.example.com/realms/kgateway-demo/protocol/openid-connect/logout',
    );
    expect(env.VITE_COMPANY_NAME).toBe('Skygate');
    expect(env.VITE_DEFAULT_APP_AUTH).toBe('OAUTH,API_KEY,API_KEY_CLIENT_ID');
  });
});

describe('PortalFrontendFeature.buildService', () => {
  test("exposes the container's http port", () => {
    const feature = new PortalFrontendFeature('portal-frontend', {});
    const service = feature.buildService();
    expect(service.kind).toBe('Service');
    expect(service.spec.ports).toEqual([{ name: 'http', port: 4000, targetPort: 'http' }]);
  });
});

describe('PortalFrontendFeature.buildHttpRoute', () => {
  test('parents to the shared demo gateway, matching / only', () => {
    const feature = new PortalFrontendFeature('portal-frontend', {
      hostname: 'portal.example.com',
      namespace: 'portal-api',
    });
    const route = feature.buildHttpRoute();
    expect(route.kind).toBe('HTTPRoute');
    expect(route.spec.parentRefs).toEqual([
      { name: 'skygate-gateway', namespace: 'kgateway-system' },
    ]);
    expect(route.spec.hostnames).toEqual(['portal.example.com']);
    expect(route.spec.rules[0].matches).toEqual([{ path: { type: 'PathPrefix', value: '/' } }]);
    expect(route.spec.rules[0].backendRefs).toEqual([{ name: 'portal-frontend', port: 4000 }]);
  });
});

describe('PortalFrontendFeature.deploy (dry run)', () => {
  test('renders exactly three documents: Deployment, Service, HTTPRoute', async () => {
    const feature = new PortalFrontendFeature('portal-frontend', {
      hostname: 'portal.example.com',
      dryRun: true,
    });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(3);
    expect(feature._dryRunYaml[0]).toContain('kind: Deployment');
    expect(feature._dryRunYaml[1]).toContain('kind: Service');
    expect(feature._dryRunYaml[2]).toContain('kind: HTTPRoute');
  });
});
