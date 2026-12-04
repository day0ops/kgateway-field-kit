import { test, expect, describe } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { ProgressiveDeliveryFeature } from '../../features/progressive-delivery/index.js';

function baseConfig(overrides = {}) {
  return {
    instanceName: 'skygate-canary',
    image: 'skygate:dev',
    routeName: 'routing-basic',
    hostname: 'skygate.example.com',
    gitopsName: 'progressive-delivery-walkthrough',
    repoURL: 'https://github.com/example/gitops',
    targetRevision: 'main',
    ...overrides,
  };
}

describe('ProgressiveDeliveryFeature.buildRollout', () => {
  test('builds a Rollout with a canary strategy targeting the Gateway API plugin', () => {
    const feature = new ProgressiveDeliveryFeature('progressive-delivery', baseConfig());
    const rollout = feature.buildRollout();

    expect(rollout.kind).toBe('Rollout');
    expect(rollout.apiVersion).toBe('argoproj.io/v1alpha1');
    expect(rollout.metadata.name).toBe('skygate-canary');
    expect(rollout.spec.strategy.canary.stableService).toBe('skygate-canary-stable');
    expect(rollout.spec.strategy.canary.canaryService).toBe('skygate-canary-canary');
    expect(rollout.spec.strategy.canary.trafficRouting.plugins['argoproj-labs/gatewayAPI']).toEqual(
      {
        httpRoute: 'routing-basic',
        namespace: feature.namespace,
      },
    );
    expect(rollout.spec.strategy.canary.steps).toEqual([
      { setWeight: 20 },
      { pause: {} },
      { setWeight: 50 },
      { pause: {} },
    ]);
  });
});

describe('ProgressiveDeliveryFeature.buildStableService / buildCanaryService', () => {
  test("both select the Rollout's pods by app label", () => {
    const feature = new ProgressiveDeliveryFeature('progressive-delivery', baseConfig());
    expect(feature.buildStableService().metadata.name).toBe('skygate-canary-stable');
    expect(feature.buildCanaryService().metadata.name).toBe('skygate-canary-canary');
    expect(feature.buildStableService().spec.selector).toEqual({ app: 'skygate-canary' });
    expect(feature.buildCanaryService().spec.selector).toEqual({ app: 'skygate-canary' });
  });
});

describe('ProgressiveDeliveryFeature.buildHttpRoute', () => {
  test('re-renders the existing route name with two weighted backendRefs', () => {
    FeatureManager.setGatewayRef({
      name: 'skygate-walkthrough-gateway',
      namespace: 'kgateway-system',
    });
    const feature = new ProgressiveDeliveryFeature('progressive-delivery', baseConfig());
    const route = feature.buildHttpRoute();

    expect(route.metadata.name).toBe('routing-basic');
    expect(route.spec.hostnames).toEqual(['skygate.example.com']);
    expect(route.spec.rules[0].backendRefs).toEqual([
      { name: 'skygate-canary-stable', port: 8080, weight: 100 },
      { name: 'skygate-canary-canary', port: 8080, weight: 0 },
    ]);
  });
});

describe('ProgressiveDeliveryFeature.deploy (dry run)', () => {
  test('renders the Rollout, both Services, and the updated HTTPRoute, and never touches git', async () => {
    const { GitOpsRepo } = await import('../../src/lib/gitops-repo.js');
    const original = GitOpsRepo.ensureClone;
    let gitTouched = false;
    GitOpsRepo.ensureClone = async () => {
      gitTouched = true;
    };

    try {
      FeatureManager.setGatewayRef({
        name: 'skygate-walkthrough-gateway',
        namespace: 'kgateway-system',
      });
      const feature = new ProgressiveDeliveryFeature('progressive-delivery', {
        ...baseConfig(),
        dryRun: true,
      });
      await feature.deploy();

      const kinds = feature._dryRunYaml.map(doc => doc.match(/kind: (\w+)/)[1]);
      expect(kinds).toEqual(['Rollout', 'Service', 'Service', 'HTTPRoute']);
      expect(gitTouched).toBe(false);
    } finally {
      GitOpsRepo.ensureClone = original;
    }
  });
});

describe('ProgressiveDeliveryFeature.deploy (live)', () => {
  test('applies every resource live, then seeds the same manifests into the GitOps repo', async () => {
    const { GitOpsRepo } = await import('../../src/lib/gitops-repo.js');
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalApplyYaml = KubernetesHelper.applyYaml;
    const originalKubectl = KubernetesHelper.kubectl;
    const originalEnsureClone = GitOpsRepo.ensureClone;
    const originalWriteUseCase = GitOpsRepo.writeUseCase;
    const originalCommitAndPush = GitOpsRepo.commitAndPush;
    const calls = [];
    KubernetesHelper.applyYaml = async yamlContent =>
      calls.push(['applyYaml', yamlContent.match(/kind: (\w+)/)[1]]);
    KubernetesHelper.kubectl = async () => ({ stdout: 'Active', exitCode: 0 });
    GitOpsRepo.ensureClone = async (...args) => calls.push(['ensureClone', ...args]);
    GitOpsRepo.writeUseCase = async (...args) => calls.push(['writeUseCase', args[0]]);
    GitOpsRepo.commitAndPush = async (...args) => calls.push(['commitAndPush', ...args]);

    try {
      FeatureManager.setGatewayRef({
        name: 'skygate-walkthrough-gateway',
        namespace: 'kgateway-system',
      });
      const feature = new ProgressiveDeliveryFeature('progressive-delivery', baseConfig());
      await feature.deploy();

      const applyCalls = calls.filter(c => c[0] === 'applyYaml');
      expect(applyCalls.map(c => c[1])).toEqual(['Rollout', 'Service', 'Service', 'HTTPRoute']);

      expect(calls).toContainEqual(['ensureClone', 'https://github.com/example/gitops', 'main']);
      expect(calls).toContainEqual(['writeUseCase', 'progressive-delivery-walkthrough']);
      expect(calls.some(c => c[0] === 'commitAndPush')).toBe(true);
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
      KubernetesHelper.kubectl = originalKubectl;
      GitOpsRepo.ensureClone = originalEnsureClone;
      GitOpsRepo.writeUseCase = originalWriteUseCase;
      GitOpsRepo.commitAndPush = originalCommitAndPush;
    }
  });
});

describe('ProgressiveDeliveryFeature.cleanup', () => {
  test('removes the GitOps directory and pushes the removal, rather than deleting live resources directly', async () => {
    const { GitOpsRepo } = await import('../../src/lib/gitops-repo.js');
    const calls = [];
    const original = {
      ensureClone: GitOpsRepo.ensureClone,
      removeUseCase: GitOpsRepo.removeUseCase,
      commitAndPush: GitOpsRepo.commitAndPush,
    };
    GitOpsRepo.ensureClone = async (...args) => calls.push(['ensureClone', ...args]);
    GitOpsRepo.removeUseCase = async (...args) => calls.push(['removeUseCase', ...args]);
    GitOpsRepo.commitAndPush = async (...args) => calls.push(['commitAndPush', ...args]);

    try {
      const feature = new ProgressiveDeliveryFeature('progressive-delivery', baseConfig());
      await feature.cleanup();

      expect(calls).toEqual([
        ['ensureClone', 'https://github.com/example/gitops', 'main'],
        ['removeUseCase', 'progressive-delivery-walkthrough'],
        ['commitAndPush', 'remove use case: progressive-delivery-walkthrough'],
      ]);
    } finally {
      Object.assign(GitOpsRepo, original);
    }
  });
});
