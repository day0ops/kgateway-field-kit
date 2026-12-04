import { test, expect, describe } from 'bun:test';
import { ObservabilityChaosFeature } from '../../features/observability-chaos/index.js';

describe('ObservabilityChaosFeature.buildHttpRoute', () => {
  test('targets the backend with a native retry policy', () => {
    const feature = new ObservabilityChaosFeature('observability-chaos', {
      backendName: 'skygate',
    });
    const route = feature.buildHttpRoute();
    expect(route.kind).toBe('HTTPRoute');
    expect(route.spec.rules[0].backendRefs).toEqual([{ name: 'skygate', port: 8080 }]);
    expect(route.spec.rules[0].retry).toEqual({ attempts: 3, backoff: '1s' });
  });
});

describe('ObservabilityChaosFeature.buildBackendConfigPolicy', () => {
  test('sets circuit-breaker limits on the backend Service', () => {
    const feature = new ObservabilityChaosFeature('observability-chaos', {
      backendName: 'skygate',
    });
    const policy = feature.buildBackendConfigPolicy();
    expect(policy.kind).toBe('BackendConfigPolicy');
    expect(policy.spec.targetRefs).toEqual([{ group: '', name: 'skygate', kind: 'Service' }]);
    expect(policy.spec.circuitBreakers).toEqual({
      maxConnections: 50,
      maxPendingRequests: 50,
      maxRequests: 50,
      maxRetries: 3,
    });
  });
});

describe('ObservabilityChaosFeature.buildPodMonitor', () => {
  test("scrapes the backend's /metrics path on the http port", () => {
    const feature = new ObservabilityChaosFeature('observability-chaos', {
      backendName: 'skygate',
    });
    const podMonitor = feature.buildPodMonitor();
    expect(podMonitor.kind).toBe('PodMonitor');
    expect(podMonitor.spec.selector.matchLabels).toEqual({ app: 'skygate' });
    expect(podMonitor.spec.podMetricsEndpoints).toEqual([{ port: 'http', path: '/metrics' }]);
  });
});

describe('ObservabilityChaosFeature.deploy (dry run)', () => {
  test('renders exactly three documents', async () => {
    const feature = new ObservabilityChaosFeature('observability-chaos', {
      backendName: 'skygate',
      dryRun: true,
    });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(3);
    expect(feature._dryRunYaml[0]).toContain('kind: HTTPRoute');
    expect(feature._dryRunYaml[1]).toContain('kind: BackendConfigPolicy');
    expect(feature._dryRunYaml[2]).toContain('kind: PodMonitor');
  });
});
