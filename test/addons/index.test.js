import { test, expect, describe, beforeAll } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';

const EXPECTED_ADDONS = [
  'cert-manager',
  'external-dns',
  'aws-load-balancer-controller',
  'keycloak',
  'telemetry',
  'argocd',
  'dev-portal',
];

// ESM modules are cached: a second `await import(...)` of the same path returns
// the already-evaluated module without re-running its registration side effects.
// Import exactly once (beforeAll, not per-test) and never reset FeatureManager.features
// in this file, or the second test would run against a map the first test already cleared.
beforeAll(async () => {
  await import('../../addons/index.js');
});

describe('addons/index.js', () => {
  test('registers all 7 addons with FeatureManager', () => {
    for (const name of EXPECTED_ADDONS) {
      expect(FeatureManager.has(name)).toBe(true);
    }
  });

  test('argocd, telemetry, and dev-portal are post-gateway, the rest are pre-gateway', () => {
    expect(FeatureManager.requiresGateway('argocd')).toBe(true);
    expect(FeatureManager.requiresGateway('telemetry')).toBe(true);
    expect(FeatureManager.requiresGateway('dev-portal')).toBe(true);
    for (const name of [
      'cert-manager',
      'external-dns',
      'aws-load-balancer-controller',
      'keycloak',
    ]) {
      expect(FeatureManager.requiresGateway(name)).toBe(false);
    }
  });
});
