import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { GitopsSyncFeature } from '../../features/gitops-sync/index.js';
import { GitOpsRepo } from '../../src/lib/gitops-repo.js';
import { ArgoCdStatus } from '../../src/lib/argocd-status.js';

describe('GitopsSyncFeature.validate', () => {
  test('throws when useCaseName is missing', () => {
    const feature = new GitopsSyncFeature('gitops-sync', { repoURL: 'https://example.com/repo' });
    expect(() => feature.validate()).toThrow('gitops-sync requires config.useCaseName');
  });

  test('throws when repoURL is missing', () => {
    const feature = new GitopsSyncFeature('gitops-sync', { useCaseName: 'demo' });
    expect(() => feature.validate()).toThrow('gitops-sync requires config.repoURL');
  });

  test('passes when both are present', () => {
    const feature = new GitopsSyncFeature('gitops-sync', {
      useCaseName: 'demo',
      repoURL: 'https://example.com/repo',
    });
    expect(feature.validate()).toBe(true);
  });
});

describe('GitopsSyncFeature.deploy / cleanup', () => {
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
    };
    GitOpsRepo.checkGithubToken = () => {};
    GitOpsRepo.ensureClone = async (...args) => calls.push(['ensureClone', ...args]);
    GitOpsRepo.writeUseCase = async (...args) => calls.push(['writeUseCase', ...args]);
    GitOpsRepo.removeUseCase = async (...args) => calls.push(['removeUseCase', ...args]);
    GitOpsRepo.commitAndPush = async (...args) => calls.push(['commitAndPush', ...args]);
    ArgoCdStatus.waitForExists = async (...args) => calls.push(['waitForExists', ...args]);
    ArgoCdStatus.forceRefresh = async (...args) => calls.push(['forceRefresh', ...args]);
    ArgoCdStatus.waitForHealthy = async (...args) => calls.push(['waitForHealthy', ...args]);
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
  });

  test('deploy clones, writes, pushes, then waits for the Application to exist and become healthy, in order', async () => {
    const feature = new GitopsSyncFeature('gitops-sync', {
      useCaseName: 'demo',
      renderedDocs: [{ filename: 'skygate.yaml', yaml: 'kind: Service' }],
      repoURL: 'https://example.com/repo',
      targetRevision: 'main',
      timeout: 5,
    });
    await feature.deploy();
    expect(calls.map(c => c[0])).toEqual([
      'ensureClone',
      'writeUseCase',
      'commitAndPush',
      'waitForExists',
      'forceRefresh',
      'waitForHealthy',
    ]);
    expect(calls[0]).toEqual(['ensureClone', 'https://example.com/repo', 'main']);
    expect(calls[1]).toEqual([
      'writeUseCase',
      'demo',
      [{ filename: 'skygate.yaml', yaml: 'kind: Service' }],
    ]);
  });

  test('cleanup clones, removes, and pushes, without touching ArgoCD', async () => {
    const feature = new GitopsSyncFeature('gitops-sync', {
      useCaseName: 'demo',
      repoURL: 'https://example.com/repo',
    });
    await feature.cleanup();
    expect(calls.map(c => c[0])).toEqual(['ensureClone', 'removeUseCase', 'commitAndPush']);
  });

  test('cleanup throws a clear error instead of reaching GitOpsRepo when repoURL is missing', async () => {
    const feature = new GitopsSyncFeature('gitops-sync', { useCaseName: 'demo' });
    await expect(feature.cleanup()).rejects.toThrow('gitops-sync requires config.repoURL');
    expect(calls).toEqual([]);
  });
});
