import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { GitOpsRepo } from '../../src/lib/gitops-repo.js';
import { ArgoCdStatus } from '../../src/lib/argocd-status.js';
import { KubernetesHelper } from '../../src/lib/common.js';
import { UseCaseManager, UseCaseDeployer } from '../../src/lib/usecases.js';
import { EnvironmentManager } from '../../src/lib/environment.js';
import { GitopsSyncFeature } from '../../features/gitops-sync/index.js';

class FakeFeature extends Feature {
  async deploy() {
    await this.applyResource({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: this.config.instanceName || 'fake', namespace: this.namespace },
      data: { hello: 'world' },
    });
  }

  async cleanup() {}
}

let originalFeatures;

beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.register('fake-feature', FakeFeature);
  FeatureManager.register('gitops-sync', GitopsSyncFeature);
});

afterEach(() => {
  FeatureManager.features = originalFeatures;
});

function writeUseCaseFile(root, name, extraSpec = '') {
  const dir = join(root, 'config', 'usecases');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${name}.yaml`),
    [
      'apiVersion: kgateway.demo/v1',
      'kind: UseCase',
      'metadata:',
      `  name: ${name}`,
      'spec:',
      '  environment: test-env',
      '  features:',
      '    - name: fake-feature',
      extraSpec,
      '',
    ].join('\n'),
  );
}

function writeEnvironmentFile(root, gitopsBlock) {
  const dir = join(root, 'config', 'environments');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'test-env.yaml'),
    [
      'apiVersion: kgateway.demo/v1',
      'kind: Environment',
      'metadata:',
      '  name: test-env',
      'spec:',
      '  domains: { core: { kgateway: kgw.test.local } }',
      gitopsBlock,
      '',
    ].join('\n'),
  );
}

describe('UseCaseDeployer.resolve', () => {
  let origUseCasesDir, origEnvDir;

  beforeEach(() => {
    origUseCasesDir = UseCaseManager.USECASES_DIR;
    origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
  });

  afterEach(() => {
    UseCaseManager.USECASES_DIR = origUseCasesDir;
    EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
  });

  test('throws when the use case does not exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-resolve-missing-'));
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
    try {
      await expect(UseCaseDeployer.resolve('nope')).rejects.toThrow("Use case 'nope' not found");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('returns gitops: null and never requires an Environment gitops block when spec.gitops is not set', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-resolve-direct-'));
    writeUseCaseFile(root, 'demo');
    writeEnvironmentFile(root, ''); // no gitops: block at all
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
    EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');
    try {
      const { useCase, gitops } = await UseCaseDeployer.resolve('demo');
      expect(useCase.gitops).toBeUndefined();
      expect(gitops).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('throws when spec.gitops is true but the Environment has no spec.gitops configured', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-resolve-missing-gitops-'));
    writeUseCaseFile(root, 'demo', '  gitops: true');
    writeEnvironmentFile(root, '');
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
    EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');
    try {
      await expect(UseCaseDeployer.resolve('demo')).rejects.toThrow(
        "Environment 'test-env' has no spec.gitops configured",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolves the Environment's gitops block when spec.gitops is true", async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-resolve-gitops-'));
    writeUseCaseFile(root, 'demo', '  gitops: true');
    writeEnvironmentFile(
      root,
      '  gitops: { repoURL: "https://example.com/repo", targetRevision: main, basePath: usecases }',
    );
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
    EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');
    try {
      const { gitops } = await UseCaseDeployer.resolve('demo');
      expect(gitops.repoURL).toBe('https://example.com/repo');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('UseCaseManager.list', () => {
  test('lists use cases found under <root>/config/usecases with their descriptions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-test-'));
    const dir = join(root, 'config', 'usecases');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'demo.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        '  description: A demo use case',
        'spec: { features: [] }',
        '',
      ].join('\n'),
    );

    try {
      const useCases = await UseCaseManager.list(root);
      expect(useCases.map(u => u.name)).toEqual(['demo']);
      expect(useCases[0].description).toBe('A demo use case');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('returns an empty array when the directory does not exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-empty-'));
    try {
      expect(await UseCaseManager.list(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('UseCaseManager.load', () => {
  test('loads a use case with no environment binding as-is', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-load-'));
    const filePath = join(root, 'standalone.yaml');
    writeFileSync(
      filePath,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: standalone',
        'spec:',
        '  features:',
        '    - name: fake-feature',
        '',
      ].join('\n'),
    );

    try {
      const useCase = await UseCaseManager.load(filePath);
      expect(useCase.features).toEqual([{ name: 'fake-feature' }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('UseCaseDeployer.renderUseCase', () => {
  test('renders every feature into one file per instanceName, threading instanceName into config and defaulting namespace to the use-case name', async () => {
    const useCase = {
      features: [
        { name: 'fake-feature', instanceName: 'skygate-v1' },
        { name: 'fake-feature', instanceName: 'skygate-v2' },
      ],
    };
    const rendered = await UseCaseDeployer.renderUseCase('demo-usecase', useCase);
    expect(rendered.map(r => r.filename)).toEqual(['skygate-v1.yaml', 'skygate-v2.yaml']);
    expect(rendered[0].yaml).toContain('name: skygate-v1');
    expect(rendered[0].yaml).toContain('namespace: demo-usecase');
    expect(rendered[1].yaml).toContain('name: skygate-v2');
  });

  test('defaults instanceName to the feature name when omitted', async () => {
    const useCase = { features: [{ name: 'fake-feature', config: {} }] };
    const rendered = await UseCaseDeployer.renderUseCase('demo-usecase', useCase);
    expect(rendered[0].filename).toBe('fake-feature.yaml');
  });

  test('returns an empty array for a use case with no features', async () => {
    expect(await UseCaseDeployer.renderUseCase('demo-usecase', { features: [] })).toEqual([]);
  });

  test('skips direct:true features entirely - they have no renderable YAML', async () => {
    const useCase = {
      features: [
        { name: 'fake-feature', instanceName: 'gitops-one' },
        { name: 'fake-feature', instanceName: 'direct-one', direct: true },
      ],
    };
    const rendered = await UseCaseDeployer.renderUseCase('demo-usecase', useCase);
    expect(rendered.map(r => r.filename)).toEqual(['gitops-one.yaml']);
  });

  test('skips postSync:true features entirely - they run live after sync, not via GitOps', async () => {
    const useCase = {
      features: [
        { name: 'fake-feature', instanceName: 'gitops-one' },
        { name: 'fake-feature', instanceName: 'post-sync-one', postSync: true },
      ],
    };
    const rendered = await UseCaseDeployer.renderUseCase('demo-usecase', useCase);
    expect(rendered.map(r => r.filename)).toEqual(['gitops-one.yaml']);
  });
});

describe('UseCaseDeployer.deployRenderedFeatures / cleanupRenderedFeatures gateway ref', () => {
  let origGatewayRef;
  let origKubectl;

  beforeEach(() => {
    origGatewayRef = FeatureManager.gatewayRef;
    FeatureManager.gatewayRef = null;
    // FeatureManager.deploy's live path calls ensureNamespace; never reach an ambient cluster.
    origKubectl = KubernetesHelper.kubectl;
    KubernetesHelper.kubectl = async () => ({ stdout: 'Active', exitCode: 0 });
  });

  afterEach(() => {
    FeatureManager.gatewayRef = origGatewayRef;
    KubernetesHelper.kubectl = origKubectl;
  });

  test('deployRenderedFeatures sets the gateway ref to skygate-gateway before applying features, matching renderUseCase', async () => {
    let capturedRef = null;
    class GatewayRefCapturingFeature extends Feature {
      async deploy() {
        capturedRef = FeatureManager.getGatewayRef();
      }

      async cleanup() {}
    }
    FeatureManager.register('gateway-ref-capturing-feature', GatewayRefCapturingFeature);

    const useCase = { features: [{ name: 'gateway-ref-capturing-feature', instanceName: 'one' }] };
    await UseCaseDeployer.deployRenderedFeatures('demo-usecase', useCase);
    expect(capturedRef).toEqual({ name: 'skygate-gateway', namespace: 'kgateway-system' });
  });

  test('cleanupRenderedFeatures sets the gateway ref to skygate-gateway before cleaning up features', async () => {
    let capturedRef = null;
    class GatewayRefCapturingFeature extends Feature {
      async deploy() {}

      async cleanup() {
        capturedRef = FeatureManager.getGatewayRef();
      }
    }
    FeatureManager.register('gateway-ref-capturing-feature', GatewayRefCapturingFeature);

    const useCase = { features: [{ name: 'gateway-ref-capturing-feature', instanceName: 'one' }] };
    await UseCaseDeployer.cleanupRenderedFeatures('demo-usecase', useCase);
    expect(capturedRef).toEqual({ name: 'skygate-gateway', namespace: 'kgateway-system' });
  });
});

describe('UseCaseDeployer.deployDirectFeatures / cleanupDirectFeatures', () => {
  let origKubectl;

  beforeEach(() => {
    origKubectl = KubernetesHelper.kubectl;
    // deployDirectFeatures drives FeatureManager.deploy's live (non-dry-run) path, which calls
    // KubernetesHelper.ensureNamespace - stub it so this test never issues a real kubectl call
    // against whatever cluster context happens to be ambient in the environment.
    KubernetesHelper.kubectl = async () => ({ stdout: 'Active', exitCode: 0 });
  });

  afterEach(() => {
    KubernetesHelper.kubectl = origKubectl;
  });

  test('deployDirectFeatures runs only direct:true features, live (not dry-run)', async () => {
    const deployed = [];
    class DirectFeature extends Feature {
      async deploy() {
        deployed.push(this.config.instanceName);
      }

      async cleanup() {}
    }
    FeatureManager.register('direct-feature', DirectFeature);

    const useCase = {
      features: [
        { name: 'fake-feature', instanceName: 'gitops-one' },
        { name: 'direct-feature', instanceName: 'direct-one', direct: true },
      ],
    };
    await UseCaseDeployer.deployDirectFeatures('demo-usecase', useCase);
    expect(deployed).toEqual(['direct-one']);
  });

  test('cleanupDirectFeatures runs only direct:true features', async () => {
    const cleaned = [];
    class DirectFeature extends Feature {
      async deploy() {}
      async cleanup() {
        cleaned.push(this.config.instanceName);
      }
    }
    FeatureManager.register('direct-feature', DirectFeature);

    const useCase = {
      features: [
        { name: 'fake-feature', instanceName: 'gitops-one' },
        { name: 'direct-feature', instanceName: 'direct-one', direct: true },
      ],
    };
    await UseCaseDeployer.cleanupDirectFeatures('demo-usecase', useCase);
    expect(cleaned).toEqual(['direct-one']);
  });
});

describe('UseCaseDeployer.deployPostSyncFeatures / cleanupPostSyncFeatures', () => {
  let origKubectl;

  beforeEach(() => {
    origKubectl = KubernetesHelper.kubectl;
    KubernetesHelper.kubectl = async () => ({ stdout: 'Active', exitCode: 0 });
  });

  afterEach(() => {
    KubernetesHelper.kubectl = origKubectl;
  });

  test('deployPostSyncFeatures runs only postSync:true features', async () => {
    const deployed = [];
    class PostSyncFeature extends Feature {
      async deploy() {
        deployed.push(this.config.instanceName);
      }

      async cleanup() {}
    }
    FeatureManager.register('post-sync-feature', PostSyncFeature);

    const useCase = {
      features: [
        { name: 'fake-feature', instanceName: 'gitops-one' },
        { name: 'post-sync-feature', instanceName: 'post-sync-one', postSync: true },
      ],
    };
    await UseCaseDeployer.deployPostSyncFeatures('demo-usecase', useCase);
    expect(deployed).toEqual(['post-sync-one']);
  });

  test('cleanupPostSyncFeatures runs only postSync:true features', async () => {
    const cleaned = [];
    class PostSyncFeature extends Feature {
      async deploy() {}

      async cleanup() {
        cleaned.push(this.config.instanceName);
      }
    }
    FeatureManager.register('post-sync-feature', PostSyncFeature);

    const useCase = {
      features: [
        { name: 'fake-feature', instanceName: 'gitops-one' },
        { name: 'post-sync-feature', instanceName: 'post-sync-one', postSync: true },
      ],
    };
    await UseCaseDeployer.cleanupPostSyncFeatures('demo-usecase', useCase);
    expect(cleaned).toEqual(['post-sync-one']);
  });
});

describe('UseCaseDeployer.deploy / clean / status orchestration', () => {
  let orig = {};
  let calls;

  beforeEach(() => {
    calls = [];
    orig = {
      checkGithubToken: GitOpsRepo.checkGithubToken,
      ensureClone: GitOpsRepo.ensureClone,
      writeUseCase: GitOpsRepo.writeUseCase,
      removeUseCase: GitOpsRepo.removeUseCase,
      commitAndPush: GitOpsRepo.commitAndPush,
      waitForExists: ArgoCdStatus.waitForExists,
      forceRefresh: ArgoCdStatus.forceRefresh,
      waitForHealthy: ArgoCdStatus.waitForHealthy,
      kubectl: KubernetesHelper.kubectl,
      waitAvailable: KubernetesHelper.waitForDeploymentsAvailable,
    };
    GitOpsRepo.checkGithubToken = () => {};
    GitOpsRepo.ensureClone = async (...args) => calls.push(['ensureClone', ...args]);
    GitOpsRepo.writeUseCase = async (...args) => calls.push(['writeUseCase', ...args]);
    GitOpsRepo.removeUseCase = async (...args) => calls.push(['removeUseCase', ...args]);
    GitOpsRepo.commitAndPush = async (...args) => calls.push(['commitAndPush', ...args]);
    ArgoCdStatus.waitForExists = async (...args) => calls.push(['waitForExists', ...args]);
    ArgoCdStatus.forceRefresh = async (...args) => calls.push(['forceRefresh', ...args]);
    ArgoCdStatus.waitForHealthy = async (...args) => calls.push(['waitForHealthy', ...args]);
    KubernetesHelper.kubectl = async () => ({ stdout: 'Synced Healthy', exitCode: 0 });
    KubernetesHelper.waitForDeploymentsAvailable = async (...args) =>
      calls.push(['waitForDeploymentsAvailable', ...args]);
  });

  afterEach(() => {
    Object.assign(GitOpsRepo, {
      checkGithubToken: orig.checkGithubToken,
      ensureClone: orig.ensureClone,
      writeUseCase: orig.writeUseCase,
      removeUseCase: orig.removeUseCase,
      commitAndPush: orig.commitAndPush,
    });
    Object.assign(ArgoCdStatus, {
      waitForExists: orig.waitForExists,
      forceRefresh: orig.forceRefresh,
      waitForHealthy: orig.waitForHealthy,
    });
    KubernetesHelper.kubectl = orig.kubectl;
    KubernetesHelper.waitForDeploymentsAvailable = orig.waitAvailable;
  });

  // Uses the module-scope writeUseCaseFile(root, name, extraSpec) / writeEnvironmentFile(root,
  // gitopsBlock) defined above.

  describe('gitops mode (spec.gitops: true)', () => {
    test('deploy renders, pushes via gitops-sync, waits for sync, and never calls waitForDeploymentsAvailable', async () => {
      const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-deploy-gitops-'));
      const origUseCasesDir = UseCaseManager.USECASES_DIR;
      const origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
      writeUseCaseFile(root, 'demo', '  gitops: true');
      writeEnvironmentFile(
        root,
        '  gitops: { repoURL: "https://example.com/repo", targetRevision: main, basePath: usecases }',
      );
      UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
      EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');

      try {
        await UseCaseDeployer.deploy('demo', { timeout: 5 });
        expect(calls.map(c => c[0])).toEqual([
          'ensureClone',
          'writeUseCase',
          'commitAndPush',
          'waitForExists',
          'forceRefresh',
          'waitForHealthy',
        ]);
      } finally {
        UseCaseManager.USECASES_DIR = origUseCasesDir;
        EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('deploy runs postSync features only after ArgoCD reports healthy', async () => {
      const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-postsync-'));
      const origUseCasesDir = UseCaseManager.USECASES_DIR;
      const origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
      const origPostSync = UseCaseDeployer.deployPostSyncFeatures;
      writeUseCaseFile(root, 'demo', '  gitops: true');
      writeEnvironmentFile(
        root,
        '  gitops: { repoURL: "https://example.com/repo", targetRevision: main, basePath: usecases }',
      );

      UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
      EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');
      UseCaseDeployer.deployPostSyncFeatures = async () => {
        calls.push(['deployPostSyncFeatures']);
      };

      try {
        await UseCaseDeployer.deploy('demo', { timeout: 5 });
        const names = calls.map(c => c[0]);
        expect(names.indexOf('deployPostSyncFeatures')).toBe(names.indexOf('waitForHealthy') + 1);
      } finally {
        UseCaseDeployer.deployPostSyncFeatures = origPostSync;
        UseCaseManager.USECASES_DIR = origUseCasesDir;
        EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('clean removes and pushes via gitops-sync, without rendering', async () => {
      const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-clean-gitops-'));
      writeUseCaseFile(root, 'demo', '  gitops: true');
      writeEnvironmentFile(
        root,
        '  gitops: { repoURL: "https://example.com/repo", targetRevision: main, basePath: usecases }',
      );

      const origUseCasesDir = UseCaseManager.USECASES_DIR;
      const origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
      UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
      EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');

      try {
        await UseCaseDeployer.clean('demo');
        expect(calls.map(c => c[0])).toEqual(['ensureClone', 'removeUseCase', 'commitAndPush']);
      } finally {
        UseCaseManager.USECASES_DIR = origUseCasesDir;
        EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('status reports the live ArgoCD sync/health', async () => {
      const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-status-gitops-'));
      const origUseCasesDir = UseCaseManager.USECASES_DIR;
      const origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
      writeUseCaseFile(root, 'demo', '  gitops: true');
      writeEnvironmentFile(
        root,
        '  gitops: { repoURL: "https://example.com/repo", targetRevision: main, basePath: usecases }',
      );
      UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
      EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');
      // KubernetesHelper.kubectl is already stubbed (beforeEach) to return 'Synced Healthy'
      try {
        await UseCaseDeployer.status('demo'); // must not throw
      } finally {
        UseCaseManager.USECASES_DIR = origUseCasesDir;
        EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('deploy and clean fail clearly, instead of reaching GitOpsRepo, when the Environment gitops block has no repoURL', async () => {
      const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-gitops-no-repourl-'));
      const origUseCasesDir = UseCaseManager.USECASES_DIR;
      const origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
      writeUseCaseFile(root, 'demo', '  gitops: true');
      writeEnvironmentFile(root, '  gitops: { targetRevision: main, basePath: usecases }');
      UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
      EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');

      try {
        await expect(UseCaseDeployer.deploy('demo', { timeout: 5 })).rejects.toThrow(
          'gitops-sync requires config.repoURL',
        );
        await expect(UseCaseDeployer.clean('demo')).rejects.toThrow(
          'gitops-sync requires config.repoURL',
        );
        expect(calls).toEqual([]);
      } finally {
        UseCaseManager.USECASES_DIR = origUseCasesDir;
        EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('direct mode (no spec.gitops)', () => {
    test('deploy applies every non-direct/non-postSync feature live, then waits for deployments to become available', async () => {
      const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-deploy-direct-'));
      const origUseCasesDir = UseCaseManager.USECASES_DIR;
      const origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
      // writeUseCaseFile always sets spec.environment: test-env (needed for other use cases'
      // {{env...}} template resolution) - an Environment file must exist even though this test
      // never configures spec.gitops, since UseCaseManager.load() resolves it unconditionally.
      writeUseCaseFile(root, 'demo'); // no gitops: true
      writeEnvironmentFile(root, ''); // no gitops: block needed
      UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
      EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');
      try {
        await UseCaseDeployer.deploy('demo', { timeout: 5 });
        expect(calls).toEqual([['waitForDeploymentsAvailable', 'demo', 5]]);
      } finally {
        UseCaseManager.USECASES_DIR = origUseCasesDir;
        EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('a mid-list feature failure stops the deploy before the readiness wait or smoke tests run', async () => {
      class FailingFeature extends Feature {
        async deploy() {
          throw new Error('boom');
        }

        async cleanup() {}
      }
      FeatureManager.register('failing-feature', FailingFeature);

      const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-deploy-fail-'));
      const dir = join(root, 'config', 'usecases');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'demo.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: UseCase',
          'metadata:',
          '  name: demo',
          'spec:',
          '  features:',
          '    - { name: fake-feature, instanceName: one }',
          '    - { name: failing-feature, instanceName: two }',
          '',
        ].join('\n'),
      );
      const origUseCasesDir = UseCaseManager.USECASES_DIR;
      UseCaseManager.USECASES_DIR = dir;
      try {
        await expect(UseCaseDeployer.deploy('demo', { timeout: 5 })).rejects.toThrow('boom');
        expect(calls).toEqual([]); // never reached waitForDeploymentsAvailable
      } finally {
        UseCaseManager.USECASES_DIR = origUseCasesDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('clean cleans up every non-direct/non-postSync feature live, in reverse order, never touching GitOpsRepo', async () => {
      const cleaned = [];
      class TrackedFeature extends Feature {
        async deploy() {}
        async cleanup() {
          cleaned.push(this.config.instanceName);
        }
      }
      FeatureManager.register('tracked-feature', TrackedFeature);

      const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-clean-direct-'));
      const dir = join(root, 'config', 'usecases');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'demo.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: UseCase',
          'metadata:',
          '  name: demo',
          'spec:',
          '  features:',
          '    - { name: tracked-feature, instanceName: one }',
          '    - { name: tracked-feature, instanceName: two }',
          '',
        ].join('\n'),
      );
      const origUseCasesDir = UseCaseManager.USECASES_DIR;
      UseCaseManager.USECASES_DIR = dir;
      try {
        await UseCaseDeployer.clean('demo');
        expect(cleaned).toEqual(['two', 'one']);
        expect(calls).toEqual([]);
      } finally {
        UseCaseManager.USECASES_DIR = origUseCasesDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('status reports no separate sync status, without touching ArgoCdStatus, even before any deploy', async () => {
      const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-status-direct-'));
      const origUseCasesDir = UseCaseManager.USECASES_DIR;
      const origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
      writeUseCaseFile(root, 'demo');
      writeEnvironmentFile(root, '');
      UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
      EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');
      try {
        await UseCaseDeployer.status('demo'); // must not throw
        expect(calls).toEqual([]);
      } finally {
        UseCaseManager.USECASES_DIR = origUseCasesDir;
        EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('deploy skips smoke tests when a feature declares a hostname but runTests is false', async () => {
      const root = mkdtempSync(join(tmpdir(), 'kgw-usecases-deploy-notest-'));
      writeUseCaseFile(root, 'demo', '      config: { hostname: example.test }');
      writeEnvironmentFile(root, '');

      const origUseCasesDir = UseCaseManager.USECASES_DIR;
      const origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
      const origFetch = globalThis.fetch;
      UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
      EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');
      let fetchCalled = false;
      globalThis.fetch = async () => {
        fetchCalled = true;
        return new Response('', { status: 200 });
      };

      try {
        await UseCaseDeployer.deploy('demo', { timeout: 5, runTests: false });
        expect(fetchCalled).toBe(false);
      } finally {
        globalThis.fetch = origFetch;
        EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
        UseCaseManager.USECASES_DIR = origUseCasesDir;
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe('UseCaseDeployer.runSmokeTests', () => {
  let origFetch;

  beforeEach(() => {
    origFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  test('skips fetching entirely when no feature declares a hostname', async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return new Response('', { status: 200 });
    };

    await UseCaseDeployer.runSmokeTests('demo', {
      features: [{ name: 'fake-feature', config: {} }],
    });
    expect(fetchCalled).toBe(false);
  });

  test('passes when every hostname responds non-5xx, deduping repeated hostnames', async () => {
    const requestedUrls = [];
    globalThis.fetch = async url => {
      requestedUrls.push(url);
      return new Response('', { status: url.includes('not-found') ? 404 : 200 });
    };

    await UseCaseDeployer.runSmokeTests('demo', {
      features: [
        { name: 'a', config: { hostname: 'app.example.test' } },
        { name: 'b', config: { hostname: 'app.example.test' } },
        { name: 'c', config: { hostname: 'not-found.example.test' } },
      ],
    });

    expect(requestedUrls.sort()).toEqual([
      'https://app.example.test/',
      'https://not-found.example.test/',
    ]);
  });

  test('throws when a hostname 5xxs', async () => {
    globalThis.fetch = async () => new Response('', { status: 503 });

    await expect(
      UseCaseDeployer.runSmokeTests('demo', {
        features: [{ name: 'a', config: { hostname: 'down.example.test' } }],
      }),
    ).rejects.toThrow('failed 1 of 1 smoke test(s)');
  });

  test('throws when a hostname fails to connect', async () => {
    globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };

    await expect(
      UseCaseDeployer.runSmokeTests('demo', {
        features: [{ name: 'a', config: { hostname: 'unreachable.example.test' } }],
      }),
    ).rejects.toThrow('failed 1 of 1 smoke test(s)');
  });
});
