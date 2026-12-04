import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execaSync } from 'execa';
import yaml from 'js-yaml';
import { GitOpsRepo } from '../../src/lib/gitops-repo.js';
import { CommandRunner } from '../../src/lib/common.js';

describe('GitOpsRepo.checkGithubToken', () => {
  let origToken;
  beforeEach(() => {
    origToken = process.env.GITHUB_TOKEN;
  });
  afterEach(() => {
    if (origToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = origToken;
  });

  test('throws when GITHUB_TOKEN is unset', () => {
    delete process.env.GITHUB_TOKEN;
    expect(() => GitOpsRepo.checkGithubToken()).toThrow(/GITHUB_TOKEN/);
  });

  test('does not throw when GITHUB_TOKEN is set', () => {
    process.env.GITHUB_TOKEN = 'test-token';
    expect(() => GitOpsRepo.checkGithubToken()).not.toThrow();
  });
});

describe('GitOpsRepo.remoteUrl', () => {
  test('builds an x-access-token HTTPS remote URL from the live env var', () => {
    process.env.GITHUB_TOKEN = 'ghp_abc123';
    const url = GitOpsRepo.remoteUrl('https://github.com/day0ops/kgateway-field-kit');
    expect(url).toBe('https://x-access-token:ghp_abc123@github.com/day0ops/kgateway-field-kit.git');
    delete process.env.GITHUB_TOKEN;
  });

  test('is idempotent against a repoURL that already ends in .git', () => {
    process.env.GITHUB_TOKEN = 'ghp_abc123';
    const url = GitOpsRepo.remoteUrl('https://github.com/day0ops/kgateway-field-kit.git');
    expect(url).toBe('https://x-access-token:ghp_abc123@github.com/day0ops/kgateway-field-kit.git');
    delete process.env.GITHUB_TOKEN;
  });
});

describe('GitOpsRepo against a local bare repo', () => {
  let bareRepoDir;
  let workDir;
  let origToken;

  beforeEach(() => {
    origToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'test-token-for-local-testing';

    bareRepoDir = mkdtempSync(join(tmpdir(), 'kgw-gitops-bare-'));
    execaSync('git', ['init', '--bare', '-b', 'main', bareRepoDir]);

    // Seed the bare repo with one commit so `ensureClone` has something to clone.
    const seedDir = mkdtempSync(join(tmpdir(), 'kgw-gitops-seed-'));
    execaSync('git', ['clone', bareRepoDir, seedDir]);
    execaSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seedDir });
    execaSync('git', ['config', 'user.name', 'Test'], { cwd: seedDir });
    mkdirSync(join(seedDir, 'usecases'), { recursive: true });
    execaSync('git', ['commit', '--allow-empty', '-m', 'seed'], { cwd: seedDir });
    execaSync('git', ['push', 'origin', 'main'], { cwd: seedDir });
    rmSync(seedDir, { recursive: true, force: true });

    workDir = mkdtempSync(join(tmpdir(), 'kgw-gitops-work-'));
    process.env.KGW_FK_GITOPS_DIR = workDir;
  });

  afterEach(() => {
    delete process.env.KGW_FK_GITOPS_DIR;
    if (origToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = origToken;
    rmSync(bareRepoDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  test('ensureClone clones on first call, pulls on subsequent calls', async () => {
    await GitOpsRepo.ensureClone(bareRepoDir, 'main');
    expect(existsSync(join(workDir, '.git'))).toBe(true);
    // Second call should not throw (fetch+reset path, not re-clone).
    await GitOpsRepo.ensureClone(bareRepoDir, 'main');
    expect(existsSync(join(workDir, '.git'))).toBe(true);
  });

  test('writeUseCase clears existing files then writes the fresh set', async () => {
    await GitOpsRepo.ensureClone(bareRepoDir, 'main');
    mkdirSync(join(workDir, 'usecases', 'demo'), { recursive: true });
    const { writeFileSync } = await import('fs');
    writeFileSync(join(workDir, 'usecases', 'demo', 'stale.yaml'), 'stale: true\n');

    await GitOpsRepo.writeUseCase('demo', [{ filename: 'fresh.yaml', yaml: 'fresh: true\n' }]);

    expect(existsSync(join(workDir, 'usecases', 'demo', 'stale.yaml'))).toBe(false);
    expect(readFileSync(join(workDir, 'usecases', 'demo', 'fresh.yaml'), 'utf8')).toBe(
      'fresh: true\n',
    );
  });

  test('ensureClone refreshes the remote URL from the live GITHUB_TOKEN on every call, not just the first', async () => {
    await GitOpsRepo.ensureClone(bareRepoDir, 'main');

    const originalRun = CommandRunner.run;
    const calls = [];
    CommandRunner.run = async (command, args, options) => {
      calls.push(args);
      return originalRun(command, args, options);
    };

    try {
      process.env.GITHUB_TOKEN = 'rotated-token';
      await GitOpsRepo.ensureClone(bareRepoDir, 'main');

      const setUrlCall = calls.find(args => args[0] === 'remote' && args[1] === 'set-url');
      expect(setUrlCall).toEqual([
        'remote',
        'set-url',
        'origin',
        GitOpsRepo.remoteUrl(bareRepoDir),
      ]);

      const fetchIndex = calls.findIndex(args => args[0] === 'fetch');
      const setUrlIndex = calls.findIndex(args => args[0] === 'remote' && args[1] === 'set-url');
      expect(setUrlIndex).toBeGreaterThanOrEqual(0);
      expect(setUrlIndex).toBeLessThan(fetchIndex);
    } finally {
      CommandRunner.run = originalRun;
      delete process.env.GITHUB_TOKEN;
    }
  });

  test('removeUseCase deletes the whole use-case directory', async () => {
    await GitOpsRepo.ensureClone(bareRepoDir, 'main');
    await GitOpsRepo.writeUseCase('demo', [{ filename: 'fresh.yaml', yaml: 'fresh: true\n' }]);
    await GitOpsRepo.removeUseCase('demo');
    expect(existsSync(join(workDir, 'usecases', 'demo'))).toBe(false);
  });

  test('commitAndPush is a no-op (does not throw) when nothing is staged', async () => {
    await GitOpsRepo.ensureClone(bareRepoDir, 'main');
    await expect(GitOpsRepo.commitAndPush('no-op commit')).resolves.toBeUndefined();
  });

  test('commitAndPush commits and pushes real changes', async () => {
    await GitOpsRepo.ensureClone(bareRepoDir, 'main');
    await GitOpsRepo.writeUseCase('demo', [{ filename: 'fresh.yaml', yaml: 'fresh: true\n' }]);
    await GitOpsRepo.commitAndPush('deploy demo');

    const verifyDir = mkdtempSync(join(tmpdir(), 'kgw-gitops-verify-'));
    try {
      execaSync('git', ['clone', bareRepoDir, verifyDir]);
      expect(existsSync(join(verifyDir, 'usecases', 'demo', 'fresh.yaml'))).toBe(true);
    } finally {
      rmSync(verifyDir, { recursive: true, force: true });
    }
  });
});

describe('GitOpsRepo.patchYamlField', () => {
  let workDir;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'kgw-gitops-patch-'));
    process.env.KGW_FK_GITOPS_DIR = workDir;
  });

  afterEach(() => {
    delete process.env.KGW_FK_GITOPS_DIR;
    rmSync(workDir, { recursive: true, force: true });
  });

  test('sets a top-level field', async () => {
    const filePath = join(GitOpsRepo.WORKDIR, 'doc.yaml');
    writeFileSync(filePath, 'name: before\n', 'utf8');

    await GitOpsRepo.patchYamlField('doc.yaml', 'name', 'after');

    const content = readFileSync(filePath, 'utf8');
    expect(yaml.load(content)).toEqual({ name: 'after' });
  });

  test('sets a nested field addressed by a dotted path', async () => {
    const filePath = join(GitOpsRepo.WORKDIR, 'doc.yaml');
    writeFileSync(filePath, 'spec:\n  template:\n    version: v1\n', 'utf8');

    await GitOpsRepo.patchYamlField('doc.yaml', 'spec.template.version', 'v2');

    const content = readFileSync(filePath, 'utf8');
    expect(yaml.load(content).spec.template.version).toBe('v2');
  });

  test('sets a field inside an array, addressed by a numeric path segment', async () => {
    const filePath = join(GitOpsRepo.WORKDIR, 'doc.yaml');
    writeFileSync(
      filePath,
      yaml.dump({
        env: [
          { name: 'VERSION', value: 'v1' },
          { name: 'COLOR', value: 'blue' },
        ],
      }),
      'utf8',
    );

    await GitOpsRepo.patchYamlField('doc.yaml', 'env.0.value', 'v2');
    await GitOpsRepo.patchYamlField('doc.yaml', 'env.1.value', 'green');

    const doc = yaml.load(readFileSync(filePath, 'utf8'));
    expect(doc.env).toEqual([
      { name: 'VERSION', value: 'v2' },
      { name: 'COLOR', value: 'green' },
    ]);
  });
});
