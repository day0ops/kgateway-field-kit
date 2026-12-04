import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { CommandRunner, KubernetesHelper } from '../../src/lib/common.js';

describe('CommandRunner', () => {
  test('run executes a command and captures stdout', async () => {
    const result = await CommandRunner.run('echo', ['hello']);
    expect(result.stdout.trim()).toBe('hello');
  });

  test('exec runs a shell command string via bash -c', async () => {
    const result = await CommandRunner.exec('echo "from bash"');
    expect(result.stdout.trim()).toBe('from bash');
  });

  test('run throws on a failing command by default', async () => {
    await expect(CommandRunner.run('node', ['-e', 'process.exit(1)'])).rejects.toThrow();
  });

  test('run with ignoreError returns the error instead of throwing', async () => {
    const result = await CommandRunner.run('node', ['-e', 'process.exit(1)'], {
      ignoreError: true,
    });
    expect(result.exitCode).toBe(1);
  });

  test('redacts license key values from thrown error messages', async () => {
    try {
      await CommandRunner.run('node', [
        '-e',
        'console.error("licensing.licenseKey=SECRET123"); process.exit(1)',
      ]);
      throw new Error('expected CommandRunner.run to throw');
    } catch (error) {
      const text = `${error.stderr || ''}${error.message || ''}`;
      expect(text).not.toContain('SECRET123');
    }
  });

  test('redacts license key values embedded in the command args, not just stderr', async () => {
    try {
      await CommandRunner.run('node', [
        '-e',
        'process.exit(1)',
        '--set-string',
        'licensing.licenseKey=SECRET123',
      ]);
      throw new Error('expected CommandRunner.run to throw');
    } catch (error) {
      expect(error.command || '').not.toContain('SECRET123');
      expect(error.escapedCommand || '').not.toContain('SECRET123');
    }
  });

  test('redacts grafana admin password values embedded in the command args', async () => {
    try {
      await CommandRunner.run('node', [
        '-e',
        'process.exit(1)',
        '--set-string',
        'grafana.adminPassword=SECRET123',
      ]);
      throw new Error('expected CommandRunner.run to throw');
    } catch (error) {
      expect(error.message || '').not.toContain('SECRET123');
      expect(error.command || '').not.toContain('SECRET123');
      expect(error.escapedCommand || '').not.toContain('SECRET123');
    }
  });

  test('redacts argocd admin password hash values embedded in the command args', async () => {
    try {
      await CommandRunner.run('node', [
        '-e',
        'process.exit(1)',
        '--set-string',
        'configs.secret.argocdServerAdminPassword=SECRET123',
      ]);
      throw new Error('expected CommandRunner.run to throw');
    } catch (error) {
      expect(error.message || '').not.toContain('SECRET123');
      expect(error.command || '').not.toContain('SECRET123');
      expect(error.escapedCommand || '').not.toContain('SECRET123');
    }
  });

  test('redacts cloudflare api token values embedded in the command args', async () => {
    try {
      await CommandRunner.run('node', [
        '-e',
        'process.exit(1)',
        '--from-literal=api-token=SECRET123',
      ]);
      throw new Error('expected CommandRunner.run to throw');
    } catch (error) {
      expect(error.message || '').not.toContain('SECRET123');
      expect(error.command || '').not.toContain('SECRET123');
      expect(error.escapedCommand || '').not.toContain('SECRET123');
    }
  });

  test('redacts a GitHub x-access-token embedded in a git remote URL argument', async () => {
    try {
      await CommandRunner.run('git', [
        'clone',
        '--branch',
        'nonexistent-branch-xyz',
        'https://x-access-token:SECRET123@github.com/day0ops/kgateway-field-kit.git',
        `/tmp/kgw-redact-test-${Date.now()}`,
      ]);
      throw new Error('expected CommandRunner.run to throw');
    } catch (error) {
      expect(error.message || '').not.toContain('SECRET123');
      expect(error.command || '').not.toContain('SECRET123');
      expect(error.escapedCommand || '').not.toContain('SECRET123');
      expect(error.stderr || '').not.toContain('SECRET123');
      expect(error.command || '').toContain('x-access-token:***REDACTED***@github.com');
    }
  });
});

describe('KubernetesHelper context tracking', () => {
  test('setDefaultContext/getDefaultContext round-trip, including clearing to null', () => {
    KubernetesHelper.setDefaultContext('my-context');
    expect(KubernetesHelper.getDefaultContext()).toBe('my-context');
    KubernetesHelper.setDefaultContext(null);
    expect(KubernetesHelper.getDefaultContext()).toBe(null);
  });
});

describe('KubernetesHelper.waitForDeploymentsAvailable', () => {
  let origKubectl;

  beforeEach(() => {
    origKubectl = KubernetesHelper.kubectl;
  });

  afterEach(() => {
    KubernetesHelper.kubectl = origKubectl;
  });

  test('returns without calling kubectl wait when the namespace has no deployments', async () => {
    const calls = [];
    KubernetesHelper.kubectl = async args => {
      calls.push(args);
      return { stdout: '', exitCode: 0 };
    };
    await KubernetesHelper.waitForDeploymentsAvailable('demo-ns', 5);
    expect(calls).toEqual([['get', 'deployment', '-n', 'demo-ns', '-o', 'name']]);
  });

  test('runs kubectl rollout status for each deployment, with the given timeout, when deployments exist', async () => {
    const calls = [];
    KubernetesHelper.kubectl = async args => {
      calls.push(args);
      if (args[0] === 'get')
        return { stdout: 'deployment/skygate\ndeployment/portal\n', exitCode: 0 };
      return { stdout: '', exitCode: 0 };
    };
    await KubernetesHelper.waitForDeploymentsAvailable('demo-ns', 5);
    expect(calls.slice(1)).toEqual([
      ['rollout', 'status', 'deployment/skygate', '-n', 'demo-ns', '--timeout=5s'],
      ['rollout', 'status', 'deployment/portal', '-n', 'demo-ns', '--timeout=5s'],
    ]);
  });

  test('propagates the error when a deployment never completes its rollout', async () => {
    KubernetesHelper.kubectl = async args => {
      if (args[0] === 'get') return { stdout: 'deployment/skygate\n', exitCode: 0 };
      throw new Error('timed out waiting for the condition');
    };
    await expect(KubernetesHelper.waitForDeploymentsAvailable('demo-ns', 5)).rejects.toThrow(
      'timed out waiting for the condition',
    );
  });
});
