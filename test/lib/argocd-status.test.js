import { test, expect, describe } from 'bun:test';
import { KubernetesHelper } from '../../src/lib/common.js';
import { ArgoCdStatus } from '../../src/lib/argocd-status.js';

describe('ArgoCdStatus.parseStatus', () => {
  test('parses "Synced Healthy" into both fields', () => {
    expect(ArgoCdStatus.parseStatus('Synced Healthy')).toEqual({
      sync: 'Synced',
      health: 'Healthy',
    });
  });

  test('parses a not-yet-synced/progressing state', () => {
    expect(ArgoCdStatus.parseStatus('OutOfSync Progressing')).toEqual({
      sync: 'OutOfSync',
      health: 'Progressing',
    });
  });

  test('returns nulls for empty output (Application not found yet)', () => {
    expect(ArgoCdStatus.parseStatus('')).toEqual({ sync: null, health: null });
  });
});

describe('ArgoCdStatus.getStatus', () => {
  test("fetches and parses the named Application's current status, bounded with a timeout", async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    let capturedOptions;
    KubernetesHelper.kubectl = async (args, options) => {
      capturedOptions = options;
      return { stdout: 'Synced Healthy', exitCode: 0 };
    };
    try {
      const status = await ArgoCdStatus.getStatus('demo');
      expect(status).toEqual({ sync: 'Synced', health: 'Healthy' });
      expect(capturedOptions).toEqual({ ignoreError: true, timeout: 15000 });
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});

describe('ArgoCdStatus.waitForHealthy', () => {
  test('resolves as soon as the Application reports Synced/Healthy', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    const calls = [];
    KubernetesHelper.kubectl = async (args, options) => {
      calls.push({ args, options });
      return { stdout: 'Synced Healthy', exitCode: 0 };
    };
    try {
      await expect(
        ArgoCdStatus.waitForHealthy('demo', { timeout: 5, pollIntervalMs: 10 }),
      ).resolves.toBeUndefined();

      expect(calls[0].args).toContain('application.argoproj.io');
      expect(calls[0].args).toContain('argocd');
      expect(calls[0].args).toContain('demo');
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('throws with the last-seen status after the timeout elapses', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    KubernetesHelper.kubectl = async () => ({ stdout: 'OutOfSync Progressing', exitCode: 0 });
    try {
      await expect(
        ArgoCdStatus.waitForHealthy('demo', { timeout: 0.05, pollIntervalMs: 10 }),
      ).rejects.toThrow(/OutOfSync.*Progressing/s);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  function fakeSpinner() {
    const calls = [];
    return {
      calls,
      start: text => calls.push(['start', text]),
      setText: text => calls.push(['setText', text]),
      succeed: message => calls.push(['succeed', message]),
      fail: message => calls.push(['fail', message]),
    };
  }

  test('never touches an externally-passed spinner - the caller owns its lifecycle', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    KubernetesHelper.kubectl = async () => ({ stdout: 'Synced Healthy', exitCode: 0 });
    const spinner = fakeSpinner();
    try {
      await ArgoCdStatus.waitForHealthy('demo', { timeout: 5, pollIntervalMs: 10, spinner });
      expect(spinner.calls).toEqual([]);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('still throws on timeout with an externally-passed spinner, without touching it', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    KubernetesHelper.kubectl = async () => ({ stdout: 'OutOfSync Progressing', exitCode: 0 });
    const spinner = fakeSpinner();
    try {
      await expect(
        ArgoCdStatus.waitForHealthy('demo', { timeout: 0.05, pollIntervalMs: 10, spinner }),
      ).rejects.toThrow(/OutOfSync.*Progressing/s);
      expect(spinner.calls).toEqual([]);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});

describe('ArgoCdStatus.forceRefresh', () => {
  test('annotates the Application with a hard-refresh request', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    const calls = [];
    KubernetesHelper.kubectl = async (args, options) => {
      calls.push({ args, options });
      return { stdout: '', exitCode: 0 };
    };
    try {
      await ArgoCdStatus.forceRefresh('demo');
      expect(calls[0].args).toEqual([
        'annotate',
        'application.argoproj.io',
        'demo',
        '-n',
        'argocd',
        'argocd.argoproj.io/refresh=hard',
        '--overwrite',
      ]);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});

describe('ArgoCdStatus.waitForExists', () => {
  test('resolves as soon as the Application can be fetched', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    const calls = [];
    KubernetesHelper.kubectl = async (args, options) => {
      calls.push({ args, options });
      return { stdout: '', exitCode: 0 };
    };
    try {
      await expect(
        ArgoCdStatus.waitForExists('demo', { timeout: 5, pollIntervalMs: 10 }),
      ).resolves.toBeUndefined();
      expect(calls[0].args).toEqual(['get', 'application.argoproj.io', 'demo', '-n', 'argocd']);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('retries past a NotFound before the Application appears', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    const exitCodes = [1, 1, 0];
    KubernetesHelper.kubectl = async () => ({ stdout: '', exitCode: exitCodes.shift() });
    try {
      await expect(
        ArgoCdStatus.waitForExists('demo', { timeout: 5, pollIntervalMs: 10 }),
      ).resolves.toBeUndefined();
      expect(exitCodes).toEqual([]);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('throws naming the Application if it never appears within the timeout', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    KubernetesHelper.kubectl = async () => ({ stdout: '', exitCode: 1 });
    try {
      await expect(
        ArgoCdStatus.waitForExists('demo', { timeout: 0.05, pollIntervalMs: 10 }),
      ).rejects.toThrow(/demo/);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});

describe('ArgoCdStatus.waitForSynced', () => {
  test('resolves as soon as sync status is Synced, regardless of health', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    KubernetesHelper.kubectl = async () => ({ stdout: 'Synced Progressing', exitCode: 0 });
    try {
      await expect(
        ArgoCdStatus.waitForSynced('demo', { timeout: 5, pollIntervalMs: 10 }),
      ).resolves.toBeUndefined();
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('throws with the last-seen sync status after the timeout elapses', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    KubernetesHelper.kubectl = async () => ({ stdout: 'OutOfSync Progressing', exitCode: 0 });
    try {
      await expect(
        ArgoCdStatus.waitForSynced('demo', { timeout: 0.05, pollIntervalMs: 10 }),
      ).rejects.toThrow(/OutOfSync/);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});
