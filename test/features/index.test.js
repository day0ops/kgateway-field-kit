import { test, expect, describe, beforeAll } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';

const EXPECTED_FEATURES = [
  'skygate',
  'routing-canary',
  'routing-grpc',
  'routing-transcoding',
  'auth-jwt-realm',
  'auth-jwt-policy',
  'observability-chaos',
  'portal-api',
  'workshop-backend',
  'routing-tls-sni',
  'auth-jwt-local',
  'static-manifests',
  'routing-mtls-single-tenant',
  'routing-mtls-multi-tenant',
];

// Same ESM-caching caveat as addons/index.js's own test (sub-project B): import exactly once
// via beforeAll, never reset FeatureManager.features in this file.
beforeAll(async () => {
  await import('../../features/index.js');
});

describe('features/index.js', () => {
  test('registers all 14 use-case features with FeatureManager', () => {
    for (const name of EXPECTED_FEATURES) {
      expect(FeatureManager.has(name)).toBe(true);
    }
  });
});
