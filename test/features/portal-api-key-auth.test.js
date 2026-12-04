import { test, expect, describe } from 'bun:test';
import { PortalApiKeyAuthFeature } from '../../features/portal-api-key-auth/index.js';

describe('PortalApiKeyAuthFeature defaults', () => {
  test('defaults the target route and api-key header', () => {
    const feature = new PortalApiKeyAuthFeature('portal-api-key-auth', {});
    expect(feature.targetRouteName).toBe('portal-api-public');
    expect(feature.apiKeyHeader).toBe('api-key');
  });
});

describe('PortalApiKeyAuthFeature.buildAuthConfig', () => {
  test("points portalAuth at the Portal backend's internal Service URL", () => {
    const feature = new PortalApiKeyAuthFeature('portal-api-key-auth', { namespace: 'portal-api' });
    const config = feature.buildAuthConfig();
    expect(config.kind).toBe('AuthConfig');
    expect(config.spec.configs[0].portalAuth).toEqual({
      url: 'http://portal-dev-portal.kgateway-system.svc.cluster.local:8080',
      apiKey: { header: 'api-key' },
    });
  });
});

describe('PortalApiKeyAuthFeature.buildTrafficPolicy', () => {
  test('targets the configured route via entExtAuth', () => {
    const feature = new PortalApiKeyAuthFeature('portal-api-key-auth', {
      targetRouteName: 'custom-route',
    });
    const policy = feature.buildTrafficPolicy();
    expect(policy.kind).toBe('EnterpriseKgatewayTrafficPolicy');
    expect(policy.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'custom-route' },
    ]);
    expect(policy.spec.entExtAuth).toEqual({ authConfigRef: { name: 'portal-api-key-auth' } });
  });
});

describe('PortalApiKeyAuthFeature.deploy (dry run)', () => {
  test('renders exactly two documents: AuthConfig, EnterpriseKgatewayTrafficPolicy', async () => {
    const feature = new PortalApiKeyAuthFeature('portal-api-key-auth', { dryRun: true });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(2);
    expect(feature._dryRunYaml[0]).toContain('kind: AuthConfig');
    expect(feature._dryRunYaml[1]).toContain('kind: EnterpriseKgatewayTrafficPolicy');
  });
});
