import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { KubernetesHelper } from '../../src/lib/common.js';
import { StaticManifestsFeature } from '../../features/static-manifests/index.js';
import { assertResourcesSelfConsistent } from './static-manifests-consistency.js';

let originalFeatures;
let originalKubectl;

beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.gatewayRef = null;
  FeatureManager.register('static-manifests', StaticManifestsFeature);
  originalKubectl = KubernetesHelper.kubectl;
});

afterEach(() => {
  FeatureManager.features = originalFeatures;
  FeatureManager.gatewayRef = null;
  KubernetesHelper.kubectl = originalKubectl;
});

function backendConfigPolicy() {
  return {
    apiVersion: 'gateway.kgateway.dev/v1alpha1',
    kind: 'BackendConfigPolicy',
    metadata: { name: 'buffer-policy' },
    spec: {
      targetRefs: [{ group: '', kind: 'Service', name: 'skygate' }],
      bufferLimitBytes: 1048576,
    },
  };
}

function rateLimitConfig() {
  return {
    apiVersion: 'gateway.kgateway.dev/v1alpha1',
    kind: 'RateLimitConfig',
    metadata: { name: 'rl-config' },
    spec: {
      descriptors: [
        { key: 'generic_key', value: 'counter', rateLimit: { requestsPerUnit: 5, unit: 'minute' } },
      ],
    },
  };
}

describe('StaticManifestsFeature.deploy (dry run)', () => {
  test('applies every configured resource, defaulting namespace onto each', async () => {
    const docs = await FeatureManager.deploy(
      'static-manifests',
      { namespace: 'tour', resources: [backendConfigPolicy(), rateLimitConfig()] },
      { dryRun: true },
    );

    expect(docs.length).toBe(2);
    expect(docs[0]).toContain('kind: BackendConfigPolicy');
    expect(docs[0]).toContain('name: buffer-policy');
    expect(docs[0]).toContain('namespace: tour');
    expect(docs[1]).toContain('kind: RateLimitConfig');
    expect(docs[1]).toContain('name: rl-config');
    expect(docs[1]).toContain('namespace: tour');
  });

  test('does not override a resource that already specifies its own namespace', async () => {
    const resource = backendConfigPolicy();
    resource.metadata.namespace = 'other-ns';

    const docs = await FeatureManager.deploy(
      'static-manifests',
      { namespace: 'tour', resources: [resource] },
      { dryRun: true },
    );

    expect(docs[0]).toContain('namespace: other-ns');
  });
});

describe('StaticManifestsFeature.cleanup (raw resources)', () => {
  test('deletes every resources entry by kind/name, in reverse order', async () => {
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    const feature = new StaticManifestsFeature('static-manifests', {
      namespace: 'tour',
      resources: [backendConfigPolicy(), rateLimitConfig()],
    });
    await feature.cleanup();

    expect(deleted.length).toBe(2);
    expect(deleted[0]).toEqual([
      'delete',
      'RateLimitConfig',
      'rl-config',
      '-n',
      'tour',
      '--ignore-not-found=true',
    ]);
    expect(deleted[1]).toEqual([
      'delete',
      'BackendConfigPolicy',
      'buffer-policy',
      '-n',
      'tour',
      '--ignore-not-found=true',
    ]);
  });
});

describe('StaticManifestsFeature labelPatches', () => {
  test('dry-run renders a kubectl label command, not a fabricated YAML block', async () => {
    const docs = await FeatureManager.deploy(
      'static-manifests',
      {
        namespace: 'tour',
        labelPatches: [
          {
            resource: 'HTTPRoute',
            name: 'routing-basic',
            labels: { 'tour.kgw/target-selector-demo': 'enabled' },
          },
        ],
      },
      { dryRun: true },
    );

    expect(docs.length).toBe(1);
    expect(docs[0]).toBe(
      'kubectl label HTTPRoute routing-basic -n tour tour.kgw/target-selector-demo=enabled --overwrite',
    );
    expect(docs[0]).not.toContain('kind:');
  });

  test('live deploy applies the label via `kubectl label`, and cleanup removes the same keys via `<key>-`', async () => {
    const calls = [];
    KubernetesHelper.kubectl = async args => {
      calls.push(args);
      return { stdout: '', exitCode: 0 };
    };

    const config = {
      namespace: 'tour',
      labelPatches: [
        {
          resource: 'HTTPRoute',
          name: 'routing-basic',
          labels: { 'tour.kgw/target-selector-demo': 'enabled' },
        },
      ],
    };
    const feature = new StaticManifestsFeature('static-manifests', config);

    await feature.deploy();
    expect(calls).toEqual([
      [
        'label',
        'HTTPRoute',
        'routing-basic',
        '-n',
        'tour',
        'tour.kgw/target-selector-demo=enabled',
        '--overwrite',
      ],
    ]);

    await feature.cleanup();
    expect(calls).toEqual([
      [
        'label',
        'HTTPRoute',
        'routing-basic',
        '-n',
        'tour',
        'tour.kgw/target-selector-demo=enabled',
        '--overwrite',
      ],
      ['label', 'HTTPRoute', 'routing-basic', '-n', 'tour', 'tour.kgw/target-selector-demo-'],
    ]);
  });

  test('cleanup does not issue any kubectl label calls in dry-run mode', async () => {
    const calls = [];
    KubernetesHelper.kubectl = async args => {
      calls.push(args);
      return { stdout: '', exitCode: 0 };
    };

    const feature = new StaticManifestsFeature('static-manifests', {
      namespace: 'tour',
      dryRun: true,
      labelPatches: [{ resource: 'HTTPRoute', name: 'routing-basic', labels: { foo: 'bar' } }],
    });
    await feature.cleanup();

    expect(calls.length).toBe(0);
  });
});

describe('assertResourcesSelfConsistent', () => {
  test('passes when a targetRefs name matches a resource created in the same array', () => {
    const resources = [{ kind: 'Service', metadata: { name: 'skygate' } }, backendConfigPolicy()];
    expect(() => assertResourcesSelfConsistent(resources)).not.toThrow();
  });

  test('throws when a targetRefs name matches nothing in resources and no exemption is declared', () => {
    expect(() => assertResourcesSelfConsistent([backendConfigPolicy()])).toThrow(/skygate/);
  });

  test('passes when the target is flagged external with a documented reason', () => {
    const resources = [
      backendConfigPolicy(),
      {
        external: true,
        kind: 'Service',
        name: 'skygate',
        reason: 'created by workshop-backend, not this screen',
      },
    ];
    expect(() => assertResourcesSelfConsistent(resources)).not.toThrow();
  });

  test('throws when an external entry is missing a documented reason', () => {
    const resources = [backendConfigPolicy(), { external: true, kind: 'Service', name: 'skygate' }];
    expect(() => assertResourcesSelfConsistent(resources)).toThrow(/reason/);
  });

  test('targetSelectors matches by kind + matchLabels against a resource in the same array', () => {
    const resources = [
      {
        kind: 'HTTPRoute',
        metadata: { name: 'routing-basic', labels: { 'tour.kgw/target-selector-demo': 'enabled' } },
      },
      {
        kind: 'BackendConfigPolicy',
        metadata: { name: 'selector-policy' },
        spec: {
          targetSelectors: [
            { kind: 'HTTPRoute', matchLabels: { 'tour.kgw/target-selector-demo': 'enabled' } },
          ],
        },
      },
    ];
    expect(() => assertResourcesSelfConsistent(resources)).not.toThrow();
  });

  test('targetSelectors with no matching labels anywhere and no external exemption throws', () => {
    const resources = [
      {
        kind: 'BackendConfigPolicy',
        metadata: { name: 'selector-policy' },
        spec: {
          targetSelectors: [
            { kind: 'HTTPRoute', matchLabels: { 'tour.kgw/target-selector-demo': 'enabled' } },
          ],
        },
      },
    ];
    expect(() => assertResourcesSelfConsistent(resources)).toThrow();
  });

  test('targetSelectors satisfied by a flagged-external selector with a documented reason', () => {
    const resources = [
      {
        kind: 'BackendConfigPolicy',
        metadata: { name: 'selector-policy' },
        spec: {
          targetSelectors: [
            { kind: 'HTTPRoute', matchLabels: { 'tour.kgw/target-selector-demo': 'enabled' } },
          ],
        },
      },
      {
        external: true,
        kind: 'HTTPRoute',
        matchLabels: { 'tour.kgw/target-selector-demo': 'enabled' },
        reason: "routing-basic, labeled by this screen's labelPatches",
      },
    ];
    expect(() => assertResourcesSelfConsistent(resources)).not.toThrow();
  });
});
