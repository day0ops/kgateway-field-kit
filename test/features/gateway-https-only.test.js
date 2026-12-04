import { test, expect, describe } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { GatewayHttpsOnlyFeature } from '../../features/gateway-https-only/index.js';

describe('GatewayHttpsOnlyFeature.validate', () => {
  test('throws when hostname is missing', () => {
    const feature = new GatewayHttpsOnlyFeature('gateway-https-only', {});
    expect(() => feature.validate()).toThrow(/hostname/);
  });

  test('passes when hostname is set', () => {
    const feature = new GatewayHttpsOnlyFeature('gateway-https-only', {
      hostname: 'skygate.example.com',
    });
    expect(feature.validate()).toBe(true);
  });
});

describe('GatewayHttpsOnlyFeature.deploy (dry run)', () => {
  test('renders the Gateway with only the https listener', async () => {
    FeatureManager.setGatewayRef({ name: 'skygate-gateway', namespace: 'kgateway-system' });
    const feature = new GatewayHttpsOnlyFeature('gateway-https-only', {
      hostname: 'skygate.example.com',
      dryRun: true,
    });
    await feature.deploy();

    expect(feature._dryRunYaml).toHaveLength(1);
    expect(feature._dryRunYaml[0]).toContain('kind: Gateway');
    expect(feature._dryRunYaml[0]).toContain('name: https');
    expect(feature._dryRunYaml[0]).not.toContain('name: http\n');
  });
});

describe('GatewayHttpsOnlyFeature.cleanup', () => {
  test('re-applies the Gateway with both listeners restored', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalApplyYaml = KubernetesHelper.applyYaml;
    const applied = [];
    KubernetesHelper.applyYaml = async yamlContent => applied.push(yamlContent);

    try {
      FeatureManager.setGatewayRef({ name: 'skygate-gateway', namespace: 'kgateway-system' });
      const feature = new GatewayHttpsOnlyFeature('gateway-https-only', {
        hostname: 'skygate.example.com',
      });
      await feature.cleanup();

      expect(applied).toHaveLength(1);
      expect(applied[0]).toContain('name: http');
      expect(applied[0]).toContain('name: https');
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
    }
  });
});
