// test/addons/dev-portal.test.js
import { test, expect, describe, beforeEach } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { DevPortalFeature } from '../../addons/dev-portal/index.js';

beforeEach(() => {
  FeatureManager.setGatewayRef({ name: 'skygate-gateway', namespace: 'kgateway-system' });
});

describe('DevPortalFeature defaults', () => {
  test('defaults to the kgateway-system namespace and the pinned chart version', () => {
    const feature = new DevPortalFeature('dev-portal', {});
    expect(feature.namespace).toBe('kgateway-system');
    expect(feature.chartVersion).toBe('2.4.0');
  });

  test('config overrides defaults', () => {
    const feature = new DevPortalFeature('dev-portal', {
      namespace: 'custom-ns',
      version: '2.4.1',
    });
    expect(feature.namespace).toBe('custom-ns');
    expect(feature.chartVersion).toBe('2.4.1');
  });
});

describe('DevPortalFeature static', () => {
  test('is a post-gateway addon', () => {
    expect(DevPortalFeature.REQUIRES_GATEWAY).toBe(true);
  });
});

describe('DevPortalFeature.buildPortalParameters', () => {
  test('builds a minimal PortalParameters in the feature namespace', () => {
    const feature = new DevPortalFeature('dev-portal', {});
    const params = feature.buildPortalParameters();
    expect(params.kind).toBe('PortalParameters');
    expect(params.metadata).toEqual({ name: 'dev-portal-params', namespace: 'kgateway-system' });
    expect(params.spec).toEqual({});
  });

  test('buildPortalParameters includes idpServerURL when configured', () => {
    const feature = new DevPortalFeature('dev-portal', {
      idpServerURL: 'https://keycloak.example.com/realms/kgateway-demo',
    });
    const params = feature.buildPortalParameters();
    expect(params.spec).toEqual({
      idpServerURL: 'https://keycloak.example.com/realms/kgateway-demo',
    });
  });
});

describe('DevPortalFeature.buildPortal', () => {
  test('references its PortalParameters and wildcards apiProductRefs', () => {
    const feature = new DevPortalFeature('dev-portal', {});
    const portal = feature.buildPortal();
    expect(portal.kind).toBe('Portal');
    expect(portal.metadata).toEqual({ name: 'dev-portal', namespace: 'kgateway-system' });
    expect(portal.spec.parametersRef).toEqual({ name: 'dev-portal-params' });
    expect(portal.spec.visibility).toEqual({ public: true });
    expect(portal.spec.apiProductRefs).toEqual([{ name: '*', namespace: '*' }]);
  });
});

describe('DevPortalFeature.buildHttpRoute', () => {
  test('routes to the web server the controller deploys for the Portal, not portal-controller itself', () => {
    const feature = new DevPortalFeature('dev-portal', { hostname: 'portal.example.com' });
    const route = feature.buildHttpRoute();
    expect(route.kind).toBe('HTTPRoute');
    expect(route.spec.hostnames).toEqual(['portal.example.com']);
    expect(route.spec.rules[0].backendRefs).toEqual([
      { name: 'portal-dev-portal', namespace: 'kgateway-system', port: 8080 },
    ]);
  });

  test('parents to the shared demo gateway, same as the frontend it coexists with', () => {
    const feature = new DevPortalFeature('dev-portal', { hostname: 'portal.example.com' });
    const route = feature.buildHttpRoute();
    expect(route.spec.parentRefs).toEqual([
      { name: 'skygate-gateway', namespace: 'kgateway-system' },
    ]);
  });

  test('only matches /v1, leaving / free for a separately-routed frontend', () => {
    const feature = new DevPortalFeature('dev-portal', { hostname: 'portal.example.com' });
    const route = feature.buildHttpRoute();
    expect(route.spec.rules[0].matches).toEqual([{ path: { type: 'PathPrefix', value: '/v1' } }]);
  });
});

describe('DevPortalFeature.buildJwtGatewayExtension', () => {
  test('builds a JWT provider pointed at the configured Keycloak realm', () => {
    const feature = new DevPortalFeature('dev-portal', {
      keycloakRealmUrl: 'https://keycloak.example.com/realms/kgateway-demo',
    });
    const ext = feature.buildJwtGatewayExtension();
    expect(ext.kind).toBe('GatewayExtension');
    expect(ext.metadata).toEqual({ name: 'dev-portal-jwt-keycloak', namespace: 'kgateway-system' });
    expect(ext.spec.jwt.validationMode).toBe('AllowMissing');
    expect(ext.spec.jwt.providers[0]).toEqual({
      name: 'keycloak',
      issuer: 'https://keycloak.example.com/realms/kgateway-demo',
      forwardToken: true,
      jwks: {
        remote: {
          url: 'https://keycloak.example.com/realms/kgateway-demo/protocol/openid-connect/certs',
          backendRef: { name: 'keycloak', namespace: 'keycloak', port: 8080 },
        },
      },
    });
  });
});

describe('DevPortalFeature.buildJwtTrafficPolicy', () => {
  test('targets the portal HTTPRoute via jwtAuth.extensionRef', () => {
    const feature = new DevPortalFeature('dev-portal', {
      keycloakRealmUrl: 'https://keycloak.example.com/realms/kgateway-demo',
    });
    const policy = feature.buildJwtTrafficPolicy();
    expect(policy.kind).toBe('EnterpriseKgatewayTrafficPolicy');
    expect(policy.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'portal' },
    ]);
    expect(policy.spec.jwtAuth).toEqual({ extensionRef: { name: 'dev-portal-jwt-keycloak' } });
  });
});

describe('DevPortalFeature.buildJwtReferenceGrant', () => {
  test("uses a name distinct from auth-jwt-policy's own grant into the keycloak namespace", () => {
    const feature = new DevPortalFeature('dev-portal', {
      keycloakRealmUrl: 'https://keycloak.example.com/realms/kgateway-demo',
    });
    const grant = feature.buildJwtReferenceGrant();
    expect(grant.metadata).toEqual({ name: 'dev-portal-jwt-keycloak-jwks', namespace: 'keycloak' });
    expect(grant.metadata.name).not.toBe('auth-jwt-keycloak-jwks');
    expect(grant.spec.from).toEqual([
      { group: 'gateway.kgateway.dev', kind: 'GatewayExtension', namespace: 'kgateway-system' },
    ]);
    expect(grant.spec.to).toEqual([{ group: '', kind: 'Service', name: 'keycloak' }]);
  });
});
