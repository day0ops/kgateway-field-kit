// test/lib/addons.test.js
import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { AddonInstaller, mergeAddonConfig } from '../../src/lib/addons.js';

class PreGatewayFeature extends Feature {
  async deploy() {}
  async cleanup() {}
}

class PostGatewayFeature extends Feature {
  static REQUIRES_GATEWAY = true;
  async deploy() {}
  async cleanup() {}
}

class ValidFeature extends Feature {
  async deploy() {}
  async cleanup() {}
}

class InvalidFeature extends Feature {
  validate() {
    throw new Error('missing credentials');
  }

  async deploy() {}
  async cleanup() {}
}

let originalFeatures;

beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.register('pre-addon', PreGatewayFeature);
  FeatureManager.register('post-addon', PostGatewayFeature);
  FeatureManager.register('aws-load-balancer-controller', PreGatewayFeature);
  FeatureManager.register('valid-addon', ValidFeature);
  FeatureManager.register('invalid-addon', InvalidFeature);
});

afterEach(() => {
  FeatureManager.features = originalFeatures;
});

describe('mergeAddonConfig', () => {
  test('flattens namespace/version/chartVersions into config', () => {
    const merged = mergeAddonConfig({
      name: 'cert-manager',
      namespace: 'cert-manager',
      version: '1.21.2',
      config: { letsencrypt: { enabled: true } },
    });
    expect(merged).toEqual({
      letsencrypt: { enabled: true },
      namespace: 'cert-manager',
      version: '1.21.2',
    });
  });

  test('omits absent fields rather than setting them to undefined', () => {
    const merged = mergeAddonConfig({ name: 'keycloak', config: { foo: 'bar' } });
    expect(merged).toEqual({ foo: 'bar' });
    expect('namespace' in merged).toBe(false);
  });

  test('returns an empty object for a nullish addon', () => {
    expect(mergeAddonConfig(null)).toEqual({});
    expect(mergeAddonConfig(undefined)).toEqual({});
  });
});

describe('AddonInstaller.splitByGatewayDependency', () => {
  test('puts REQUIRES_GATEWAY addons in postGateway and the rest in preGateway', () => {
    const { preGateway, postGateway } = AddonInstaller.splitByGatewayDependency([
      { name: 'pre-addon' },
      { name: 'post-addon' },
    ]);
    expect(preGateway.map(a => a.name)).toEqual(['pre-addon']);
    expect(postGateway.map(a => a.name)).toEqual(['post-addon']);
  });

  test('returns empty arrays for an empty or missing list', () => {
    expect(AddonInstaller.splitByGatewayDependency([])).toEqual({
      preGateway: [],
      postGateway: [],
    });
    expect(AddonInstaller.splitByGatewayDependency()).toEqual({ preGateway: [], postGateway: [] });
  });
});

describe('AddonInstaller.sortForCleanup', () => {
  test('defers cert-manager, external-dns, and aws-load-balancer-controller to the end, in that order, regardless of input order', () => {
    const sorted = AddonInstaller.sortForCleanup([
      { name: 'aws-load-balancer-controller' },
      { name: 'dev-portal' },
      { name: 'cert-manager' },
      { name: 'argocd' },
      { name: 'external-dns' },
      { name: 'keycloak' },
    ]);
    expect(sorted.map(a => a.name)).toEqual([
      'dev-portal',
      'argocd',
      'keycloak',
      'cert-manager',
      'external-dns',
      'aws-load-balancer-controller',
    ]);
  });

  test('defers cert-manager and external-dns to the end even when declared first, as a real profile would', () => {
    const sorted = AddonInstaller.sortForCleanup([
      { name: 'cert-manager' },
      { name: 'external-dns' },
      { name: 'keycloak' },
      { name: 'telemetry' },
      { name: 'argocd' },
      { name: 'dev-portal' },
    ]);
    expect(sorted.map(a => a.name)).toEqual([
      'keycloak',
      'telemetry',
      'argocd',
      'dev-portal',
      'cert-manager',
      'external-dns',
    ]);
  });

  test('is a no-op when none of the deferred addons are present', () => {
    const sorted = AddonInstaller.sortForCleanup([{ name: 'keycloak' }, { name: 'telemetry' }]);
    expect(sorted.map(a => a.name)).toEqual(['keycloak', 'telemetry']);
  });
});

describe('AddonInstaller.validateAddons', () => {
  test('throws a combined error naming every addon that failed validation', () => {
    expect(() => AddonInstaller.validateAddons([{ name: 'invalid-addon' }])).toThrow(
      /invalid-addon: missing credentials/,
    );
  });

  test('does not throw when every addon validates successfully', () => {
    expect(() => AddonInstaller.validateAddons([{ name: 'valid-addon' }])).not.toThrow();
  });

  test('silently skips an addon with no registered feature, matching installAddon', () => {
    expect(() => AddonInstaller.validateAddons([{ name: 'does-not-exist' }])).not.toThrow();
  });
});

describe('AddonInstaller.installAddon', () => {
  test('warns and returns without throwing for an addon with no registered feature', async () => {
    await expect(AddonInstaller.installAddon({ name: 'does-not-exist' })).resolves.toBeUndefined();
  });
});

describe('AddonInstaller.installAddons / cleanupAddons with an empty list', () => {
  test('installAddons does nothing for an empty or missing list', async () => {
    await expect(AddonInstaller.installAddons([])).resolves.toBeUndefined();
    await expect(AddonInstaller.installAddons()).resolves.toBeUndefined();
  });

  test('cleanupAddons does nothing for an empty or missing list', async () => {
    await expect(AddonInstaller.cleanupAddons([])).resolves.toBeUndefined();
    await expect(AddonInstaller.cleanupAddons()).resolves.toBeUndefined();
  });
});
