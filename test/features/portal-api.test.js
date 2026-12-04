import { test, expect, describe } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { PortalApiFeature } from '../../features/portal-api/index.js';

describe('PortalApiFeature.buildHttpRoute', () => {
  test('routes the public hostname to the configured backend', () => {
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    const feature = new PortalApiFeature('portal-api', {
      backendName: 'skygate',
      hostname: 'api.example.com',
    });
    const route = feature.buildHttpRoute();
    expect(route.kind).toBe('HTTPRoute');
    expect(route.spec.hostnames).toEqual(['api.example.com']);
    expect(route.spec.rules[0].backendRefs).toEqual([{ name: 'skygate', port: 8080 }]);
  });
});

describe('PortalApiFeature.buildApiDoc', () => {
  test("fetches skygate's live OpenAPI spec via its Service", () => {
    const feature = new PortalApiFeature('portal-api', {
      backendName: 'skygate',
      namespace: 'portal-api',
    });
    const doc = feature.buildApiDoc();
    expect(doc.kind).toBe('ApiDoc');
    expect(doc.metadata).toEqual({ name: 'skygate-openapi', namespace: 'portal-api' });
    expect(doc.spec.source.kube).toEqual({
      path: '/v1/openapi.yaml',
      targetRef: { name: 'skygate', port: 8080 },
    });
  });

  test('targets the configured backend name', () => {
    const feature = new PortalApiFeature('portal-api', {
      backendName: 'skygate-auth',
      namespace: 'auth-jwt',
    });
    const doc = feature.buildApiDoc();
    expect(doc.spec.source.kube.targetRef.name).toBe('skygate-auth');
  });
});

describe('PortalApiFeature.buildApiProduct', () => {
  test('publishes the product referencing the HTTPRoute and its ApiDoc', () => {
    const feature = new PortalApiFeature('portal-api', {
      backendName: 'skygate',
      namespace: 'portal-api',
    });
    const product = feature.buildApiProduct();
    expect(product.kind).toBe('ApiProduct');
    expect(product.spec.id).toBe('skygate-flights');
    expect(product.spec.customMetadata).toEqual({ imageURL: '/images/flight-operations.webp' });
    expect(product.spec.versions[0].targetRefs[0]).toEqual({
      group: 'gateway.networking.k8s.io',
      kind: 'HTTPRoute',
      name: 'portal-api-public',
      apiDocSelectors: [{ name: 'skygate-openapi', namespace: 'portal-api' }],
    });
  });
});

describe('PortalApiFeature.buildReferenceGrant', () => {
  test("permits the platform Portal to reference this namespace's ApiProduct", () => {
    const feature = new PortalApiFeature('portal-api', {
      backendName: 'skygate',
      namespace: 'portal-api',
    });
    const grant = feature.buildReferenceGrant();
    expect(grant.kind).toBe('ReferenceGrant');
    expect(grant.metadata).toEqual({ name: 'portal-api-product-access', namespace: 'portal-api' });
    expect(grant.spec.from).toEqual([
      { group: 'portal.solo.io', kind: 'Portal', namespace: 'kgateway-system' },
    ]);
    expect(grant.spec.to).toEqual([
      { group: 'portal.solo.io', kind: 'ApiProduct', name: 'portal-api-product' },
    ]);
  });
});

describe('PortalApiFeature.buildCorsTrafficPolicy', () => {
  test('allows the portal origin to call the public route cross-origin', () => {
    const feature = new PortalApiFeature('portal-api', {
      backendName: 'skygate',
      namespace: 'portal-api',
      portalOrigin: 'https://portal.example.com',
    });
    const policy = feature.buildCorsTrafficPolicy();
    expect(policy.kind).toBe('EnterpriseKgatewayTrafficPolicy');
    expect(policy.metadata).toEqual({ name: 'portal-api-cors', namespace: 'portal-api' });
    expect(policy.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'portal-api-public' },
    ]);
    expect(policy.spec.cors.allowOrigins).toEqual(['https://portal.example.com']);
    expect(policy.spec.cors.allowHeaders).toContain('api-key');
    expect(policy.spec.cors.allowCredentials).toBe(true);
  });
});

describe('PortalApiFeature.deploy (dry run)', () => {
  test('renders exactly four documents: HTTPRoute, ApiDoc, ApiProduct, ReferenceGrant', async () => {
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    const feature = new PortalApiFeature('portal-api', { backendName: 'skygate', dryRun: true });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(4);
    expect(feature._dryRunYaml[0]).toContain('kind: HTTPRoute');
    expect(feature._dryRunYaml[1]).toContain('kind: ApiDoc');
    expect(feature._dryRunYaml[2]).toContain('kind: ApiProduct');
    expect(feature._dryRunYaml[3]).toContain('kind: ReferenceGrant');
  });

  test('also renders the CORS TrafficPolicy when portalOrigin is configured', async () => {
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    const feature = new PortalApiFeature('portal-api', {
      backendName: 'skygate',
      portalOrigin: 'https://portal.example.com',
      dryRun: true,
    });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(5);
    expect(feature._dryRunYaml[4]).toContain('kind: EnterpriseKgatewayTrafficPolicy');
  });
});
