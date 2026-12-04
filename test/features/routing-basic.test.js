import { test, expect, describe } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { RoutingBasicFeature } from '../../features/routing-basic/index.js';

describe('RoutingBasicFeature.validate', () => {
  test('throws when backendName is missing', () => {
    const feature = new RoutingBasicFeature('routing-basic', {});
    expect(() => feature.validate()).toThrow(/backendName/);
  });

  test('passes when backendName is set', () => {
    const feature = new RoutingBasicFeature('routing-basic', { backendName: 'skygate' });
    expect(feature.validate()).toBe(true);
  });
});

describe('RoutingBasicFeature.deploy (dry run)', () => {
  test('parents the HTTPRoute to the http listener section by default', async () => {
    FeatureManager.setGatewayRef({ name: 'skygate-gateway', namespace: 'kgateway-system' });
    const feature = new RoutingBasicFeature('routing-basic', {
      hostname: 'skygate.example.com',
      backendName: 'skygate',
      dryRun: true,
    });
    await feature.deploy();

    expect(feature._dryRunYaml).toHaveLength(2);
    expect(feature._dryRunYaml[1]).toContain('kind: HTTPRoute');
    expect(feature._dryRunYaml[1]).toContain('sectionName: http');
    expect(feature._dryRunYaml[1]).toContain('name: skygate');
  });

  test('parents to the https listener section when listenerName is https', async () => {
    FeatureManager.setGatewayRef({ name: 'skygate-gateway', namespace: 'kgateway-system' });
    const feature = new RoutingBasicFeature('routing-basic', {
      hostname: 'skygate.example.com',
      backendName: 'skygate',
      listenerName: 'https',
      dryRun: true,
    });
    await feature.deploy();

    expect(feature._dryRunYaml[1]).toContain('sectionName: https');
  });

  test('uses the same routeName across both listener states, so re-deploy updates in place', async () => {
    FeatureManager.setGatewayRef({ name: 'skygate-gateway', namespace: 'kgateway-system' });
    const http = new RoutingBasicFeature('routing-basic', { backendName: 'skygate', dryRun: true });
    const https = new RoutingBasicFeature('routing-basic', {
      backendName: 'skygate',
      listenerName: 'https',
      dryRun: true,
    });
    await http.deploy();
    await https.deploy();

    expect(http._dryRunYaml[1]).toContain('name: routing-basic');
    expect(https._dryRunYaml[1]).toContain('name: routing-basic');
  });

  test('also renders its parent Gateway, with both listeners, for display context', async () => {
    FeatureManager.setGatewayRef({ name: 'skygate-gateway', namespace: 'kgateway-system' });
    const feature = new RoutingBasicFeature('routing-basic', {
      hostname: 'skygate.example.com',
      backendName: 'skygate',
      dryRun: true,
    });
    await feature.deploy();

    expect(feature._dryRunYaml[0]).toContain('kind: Gateway');
    expect(feature._dryRunYaml[0]).toContain('name: skygate-gateway');
    expect(feature._dryRunYaml[0]).toContain('name: http');
    expect(feature._dryRunYaml[0]).toContain('name: https');
  });

  test('renders only the HTTPRoute when gatewayContext is false', async () => {
    FeatureManager.setGatewayRef({
      name: 'workshop-backend-gateway',
      namespace: 'kgateway-system',
    });
    const feature = new RoutingBasicFeature('routing-basic', {
      hostname: 'tour.example',
      backendName: 'workshop-backend',
      listenerName: 'https',
      gatewayContext: false,
      dryRun: true,
    });
    await feature.deploy();

    expect(feature._dryRunYaml).toHaveLength(1);
    expect(feature._dryRunYaml[0]).toContain('kind: HTTPRoute');
    expect(feature._dryRunYaml[0]).toContain('name: workshop-backend-gateway');
  });

  test('never re-applies the Gateway live - it only renders it for display', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalApplyYaml = KubernetesHelper.applyYaml;
    const appliedKinds = [];
    KubernetesHelper.applyYaml = async yamlContent =>
      appliedKinds.push(yamlContent.match(/kind: (\w+)/)[1]);

    try {
      FeatureManager.setGatewayRef({ name: 'skygate-gateway', namespace: 'kgateway-system' });
      const feature = new RoutingBasicFeature('routing-basic', {
        hostname: 'skygate.example.com',
        backendName: 'skygate',
      });
      await feature.deploy();

      expect(appliedKinds).toEqual(['HTTPRoute']);
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
    }
  });
});

describe('RoutingBasicFeature.cleanup', () => {
  test('deletes the HTTPRoute by routeName', async () => {
    const feature = new RoutingBasicFeature('routing-basic', {
      backendName: 'skygate',
      dryRun: true,
    });
    let deleted = null;
    feature.deleteResource = async (kind, name) => {
      deleted = { kind, name };
    };
    await feature.cleanup();
    expect(deleted).toEqual({ kind: 'HTTPRoute', name: 'routing-basic' });
  });
});
