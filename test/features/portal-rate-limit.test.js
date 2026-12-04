import { test, expect, describe } from 'bun:test';
import { PortalRateLimitFeature } from '../../features/portal-rate-limit/index.js';

describe('PortalRateLimitFeature.buildRateLimitConfig', () => {
  test('sets a 5-requests-per-minute default limit', () => {
    const feature = new PortalRateLimitFeature('portal-rate-limit', { namespace: 'portal-api' });
    const config = feature.buildRateLimitConfig();
    expect(config.kind).toBe('RateLimitConfig');
    expect(config.spec.raw.setDescriptors[0].rateLimit).toEqual({
      requestsPerUnit: 5,
      unit: 'MINUTE',
    });
  });

  test('wires dynamicMetadata to the portalApiKeyAuth AuthConfig name, not a placeholder', () => {
    const feature = new PortalRateLimitFeature('portal-rate-limit', { namespace: 'portal-api' });
    const config = feature.buildRateLimitConfig();
    expect(config.spec.raw.rateLimits[0].limit.dynamicMetadata.metadataKey.path).toEqual([
      { key: 'portalApiKeyAuth' },
      { key: 'rateLimit' },
    ]);
  });
});

describe('PortalRateLimitFeature.buildTrafficPolicy', () => {
  test('targets the configured route and references the RateLimitConfig by name', () => {
    const feature = new PortalRateLimitFeature('portal-rate-limit', {
      namespace: 'portal-api',
      targetRouteName: 'portal-api-public',
    });
    const policy = feature.buildTrafficPolicy();
    expect(policy.kind).toBe('EnterpriseKgatewayTrafficPolicy');
    expect(policy.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'portal-api-public' },
    ]);
    expect(policy.spec.entRateLimit.global.rateLimitConfigRefs).toEqual([
      { name: 'portal-rate-limit' },
    ]);
  });
});

describe('PortalRateLimitFeature.deploy (dry run)', () => {
  test('renders exactly two documents: RateLimitConfig, EnterpriseKgatewayTrafficPolicy', async () => {
    const feature = new PortalRateLimitFeature('portal-rate-limit', {
      namespace: 'portal-api',
      dryRun: true,
    });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(2);
    expect(feature._dryRunYaml[0]).toContain('kind: RateLimitConfig');
    expect(feature._dryRunYaml[1]).toContain('kind: EnterpriseKgatewayTrafficPolicy');
  });
});
