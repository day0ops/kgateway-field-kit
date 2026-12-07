// test/cli/base-install.test.js
import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveInfraForInstall } from '../../src/cli.js';
import { InfraStateManager } from '../../src/lib/infra-state.js';
import { KubernetesHelper } from '../../src/lib/common.js';

let tmpRoot;
let originalKubectl;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'kgw-base-install-'));
  process.env.KGW_FK_OUTPUT_BASE = join(tmpRoot, '._output', 'infra');
  originalKubectl = KubernetesHelper.kubectl;
  // resolveInfraForInstall's fallback path checks the current kubectl context;
  // stub it so tests don't depend on (or hang on) a real kubectl binary/cluster.
  KubernetesHelper.kubectl = async () => ({ stdout: '', exitCode: 0 });
});

afterEach(() => {
  delete process.env.KGW_FK_OUTPUT_BASE;
  KubernetesHelper.kubectl = originalKubectl;
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('resolveInfraForInstall', () => {
  test('returns the --infra flag value when given, regardless of profile', async () => {
    const resolved = await resolveInfraForInstall({ infra: null }, 'flag-infra');
    expect(resolved).toBe('flag-infra');
  });

  test('falls back to the profile-declared infra binding', async () => {
    const resolved = await resolveInfraForInstall({ infra: 'profile-infra' }, null);
    expect(resolved).toBe('profile-infra');
  });

  test('returns null (BYO/local) when nothing is provisioned and no binding is given', async () => {
    const resolved = await resolveInfraForInstall({ infra: null }, null);
    expect(resolved).toBe(null);
  });

  test('auto-resolves the sole provisioned infra profile when no binding is given', async () => {
    await InfraStateManager.setProvisioning('only-one', 'eks', [{ name: 'only-one' }]);
    await InfraStateManager.setProvisioned('only-one', 'eks', [
      { name: 'only-one', context: 'only-one-ctx' },
    ]);

    const resolved = await resolveInfraForInstall({ infra: null }, null);
    expect(resolved).toBe('only-one');
  });
});
