import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { Feature, FeatureManager } from '../../src/lib/feature.js';

class TestFeature extends Feature {
  async deploy() {
    await this.applyResource({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: 'test', namespace: this.namespace },
      data: { hello: 'world' },
    });
  }

  async cleanup() {
    await this.deleteResource('ConfigMap', 'test');
  }
}

class InvalidConfigFeature extends Feature {
  validate() {
    return false;
  }

  async deploy() {}

  async cleanup() {}
}

let originalFeatures;

beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.gatewayRef = null;
  FeatureManager.register('test-feature', TestFeature);
  FeatureManager.register('invalid-feature', InvalidConfigFeature);
});

afterEach(() => {
  FeatureManager.features = originalFeatures;
});

describe('FeatureManager.deploy (dry run)', () => {
  test('dry run collects YAML instead of calling kubectl', async () => {
    const docs = await FeatureManager.deploy('test-feature', {}, { dryRun: true });
    expect(docs.length).toBe(1);
    expect(docs[0]).toContain('kind: ConfigMap');
    expect(docs[0]).toContain('hello: world');
  });

  test('throws for an unregistered feature', async () => {
    await expect(FeatureManager.deploy('does-not-exist', {}, { dryRun: true })).rejects.toThrow(
      "Feature 'does-not-exist' is not registered",
    );
  });

  test('dry run skips feature.validate() entirely', async () => {
    const docs = await FeatureManager.deploy('invalid-feature', {}, { dryRun: true });
    expect(docs).toEqual([]);
  });
});

describe('FeatureManager gateway ref', () => {
  test('defaults to kgw-gateway in the default namespace', () => {
    expect(FeatureManager.getGatewayRef()).toEqual({
      name: 'kgw-gateway',
      namespace: FeatureManager.getDefaultNamespace(),
    });
  });

  test('setGatewayRef overrides name while preserving namespace, and vice versa', () => {
    FeatureManager.setGatewayRef({ name: 'custom-gw' });
    expect(FeatureManager.getGatewayRef().name).toBe('custom-gw');
    FeatureManager.setGatewayRef({ namespace: 'custom-ns' });
    expect(FeatureManager.getGatewayRef()).toEqual({ name: 'custom-gw', namespace: 'custom-ns' });
  });
});

describe('Feature.renderResource', () => {
  test('collects YAML in dry-run mode without touching the applyYaml path', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalApplyYaml = KubernetesHelper.applyYaml;
    let applyYamlCalled = false;
    KubernetesHelper.applyYaml = async () => {
      applyYamlCalled = true;
    };

    try {
      const feature = new TestFeature('test-feature', { dryRun: true });
      feature.renderResource({
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: { name: 'context-only' },
      });

      expect(feature._dryRunYaml).toHaveLength(1);
      expect(feature._dryRunYaml[0]).toContain('name: context-only');
      expect(applyYamlCalled).toBe(false);
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
    }
  });

  test('is a no-op outside dry-run mode', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalApplyYaml = KubernetesHelper.applyYaml;
    let applyYamlCalled = false;
    KubernetesHelper.applyYaml = async () => {
      applyYamlCalled = true;
    };

    try {
      const feature = new TestFeature('test-feature', {});
      feature.renderResource({
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: { name: 'context-only' },
      });

      expect(applyYamlCalled).toBe(false);
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
    }
  });
});

describe('Feature.deepMerge', () => {
  test('merges nested objects and removes keys set to undefined', () => {
    const feature = new TestFeature('test-feature', { dryRun: true });
    const merged = feature.deepMerge(
      { a: 1, b: { c: 2, d: 3 }, e: 5 },
      { b: { c: 20, d: undefined }, e: undefined },
    );
    expect(merged).toEqual({ a: 1, b: { c: 20 } });
  });
});

describe('Feature.REQUIRES_GATEWAY', () => {
  test('defaults to false and FeatureManager.requiresGateway reflects it', () => {
    expect(FeatureManager.requiresGateway('test-feature')).toBe(false);
  });

  test('a feature can opt into REQUIRES_GATEWAY', () => {
    class PostGatewayFeature extends Feature {
      static REQUIRES_GATEWAY = true;
      async deploy() {}
      async cleanup() {}
    }
    FeatureManager.register('post-gateway-feature', PostGatewayFeature);
    expect(FeatureManager.requiresGateway('post-gateway-feature')).toBe(true);
  });
});
