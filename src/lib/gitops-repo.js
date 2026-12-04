import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { readFile, writeFile } from 'fs/promises';
import yaml from 'js-yaml';
import { CommandRunner, Logger } from './common.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');

function resolveWorkDir() {
  return process.env.KGW_FK_GITOPS_DIR || join(PROJECT_ROOT, '.gitops-workdir');
}

/** Wraps a local working copy of the external GitOps repo use-case deploys are committed to. */
export class GitOpsRepo {
  /** Returns the resolved working-copy directory for the GitOps repo (KGW_FK_GITOPS_DIR env override, else <project-root>/.gitops-workdir/). */
  static get WORKDIR() {
    return resolveWorkDir();
  }

  /** Environment variables a GitOps push reads, for features and runbook steps that use this class. */
  static envVars() {
    return [
      {
        name: 'GITHUB_TOKEN',
        required: true,
        description: 'GitHub token with push access to the GitOps repo',
      },
      {
        name: 'KGW_FK_GITOPS_DIR',
        required: false,
        description: 'Local working copy of the GitOps repo (default: ./gitops-work)',
      },
    ];
  }

  /** @throws {Error} if GITHUB_TOKEN is unset */
  static checkGithubToken() {
    if (!process.env.GITHUB_TOKEN) {
      throw new Error(
        'GITHUB_TOKEN environment variable is required to push use-case deploys to the GitOps repo.\n' +
          'Please set it before running kgwfk usecase deploy/clean:\n' +
          '  export GITHUB_TOKEN="your-github-token"',
      );
    }
  }

  /** Builds an x-access-token HTTPS remote URL from the live GITHUB_TOKEN env var. */
  static remoteUrl(repoUrl) {
    // Pass through local paths unchanged
    if (!repoUrl.startsWith('http://') && !repoUrl.startsWith('https://')) {
      return repoUrl;
    }

    const withoutSuffix = repoUrl.endsWith('.git') ? repoUrl.slice(0, -4) : repoUrl;
    const withoutScheme = withoutSuffix.replace(/^https:\/\//, '');
    return `https://x-access-token:${process.env.GITHUB_TOKEN}@${withoutScheme}.git`;
  }

  /** Clones the repo into WORKDIR if absent, otherwise fetches and hard-resets to the branch tip. */
  static async ensureClone(repoUrl, branch) {
    this.checkGithubToken();
    const workDir = this.WORKDIR;

    if (!existsSync(join(workDir, '.git'))) {
      if (existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
      mkdirSync(dirname(workDir), { recursive: true });
      await CommandRunner.run('git', [
        'clone',
        '--branch',
        branch,
        this.remoteUrl(repoUrl),
        workDir,
      ]);
      Logger.info(`Cloned GitOps repo into ${workDir}`);
      return;
    }

    // Refresh the remote URL on every call so a rotated GITHUB_TOKEN is always used,
    // rather than reusing whatever token was baked into .git/config at clone time.
    await CommandRunner.run('git', ['remote', 'set-url', 'origin', this.remoteUrl(repoUrl)], {
      cwd: workDir,
    });
    await CommandRunner.run('git', ['fetch', 'origin', branch], { cwd: workDir });
    await CommandRunner.run('git', ['reset', '--hard', `origin/${branch}`], { cwd: workDir });
    Logger.info(`Updated GitOps repo working copy at ${workDir}`);
  }

  /** Replaces usecases/<name>/ entirely with the given rendered documents. */
  static async writeUseCase(name, renderedDocs) {
    const useCaseDir = join(this.WORKDIR, 'usecases', name);
    if (existsSync(useCaseDir)) rmSync(useCaseDir, { recursive: true, force: true });
    mkdirSync(useCaseDir, { recursive: true });

    for (const { filename, yaml } of renderedDocs) {
      writeFileSync(join(useCaseDir, filename), yaml, 'utf8');
    }
  }

  /**
   * Sets a single field in an already-written YAML file within WORKDIR, addressed by a
   * dotted path (numeric segments index into arrays, e.g. 'spec.template.env.0.value').
   * For targeted mutations of one field in a file this class didn't just render wholesale -
   * `writeUseCase` replaces a whole directory, this patches one value in place.
   */
  static async patchYamlField(relativePath, dottedPath, value) {
    const filePath = join(this.WORKDIR, relativePath);
    const doc = yaml.load(await readFile(filePath, 'utf8'));

    const segments = dottedPath.split('.');
    let target = doc;
    for (const segment of segments.slice(0, -1)) {
      target = target[segment];
    }
    target[segments[segments.length - 1]] = value;

    await writeFile(filePath, yaml.dump(doc, { lineWidth: -1, indent: 2 }), 'utf8');
  }

  /** Deletes usecases/<name>/ entirely. */
  static async removeUseCase(name) {
    const useCaseDir = join(this.WORKDIR, 'usecases', name);
    if (existsSync(useCaseDir)) rmSync(useCaseDir, { recursive: true, force: true });
  }

  /** Stages everything, commits, and pushes. A no-op (does not throw) if nothing changed. */
  static async commitAndPush(message) {
    const workDir = this.WORKDIR;
    await CommandRunner.run('git', ['add', '-A'], { cwd: workDir });

    const status = await CommandRunner.run('git', ['status', '--porcelain'], { cwd: workDir });
    if (!status.stdout.trim()) {
      Logger.info('No changes to commit');
      return;
    }

    await CommandRunner.run(
      'git',
      ['-c', 'user.email=kgwfk-cli@solo.io', '-c', 'user.name=kgwfk CLI', 'commit', '-m', message],
      {
        cwd: workDir,
      },
    );
    await CommandRunner.run('git', ['push', 'origin', 'HEAD'], { cwd: workDir });
    Logger.success(`Pushed: ${message}`);
  }
}
