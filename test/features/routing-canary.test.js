import { test, expect, describe } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { RoutingCanaryFeature } from '../../features/routing-canary/index.js';

describe('RoutingCanaryFeature.buildHttpRoute', () => {
  test('builds a weighted HTTPRoute from the configured backends and gateway ref', () => {
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    const feature = new RoutingCanaryFeature('routing-canary', {
      hostname: 'canary.example.com',
      backends: [
        { name: 'skygate-v1', weight: 90 },
        { name: 'skygate-v2', weight: 10 },
      ],
    });
    const route = feature.buildHttpRoute();

    expect(route.kind).toBe('HTTPRoute');
    expect(route.spec.parentRefs).toEqual([{ name: 'kgw-gateway', namespace: 'kgateway-system' }]);
    expect(route.spec.hostnames).toEqual(['canary.example.com']);
    expect(route.spec.rules[0].backendRefs).toEqual([
      { name: 'skygate-v1', port: 8080, weight: 90 },
      { name: 'skygate-v2', port: 8080, weight: 10 },
    ]);
  });
});

describe('RoutingCanaryFeature.deploy (dry run)', () => {
  test('renders exactly one HTTPRoute document', async () => {
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    const feature = new RoutingCanaryFeature('routing-canary', {
      hostname: 'canary.example.com',
      backends: [{ name: 'skygate-v1', weight: 100 }],
      dryRun: true,
    });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(1);
    expect(feature._dryRunYaml[0]).toContain('kind: HTTPRoute');
  });
});
