// test/lib/infra-state.test.js
import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { InfraStateManager } from '../../src/lib/infra-state.js';

// InfraStateManager reads KGW_FK_OUTPUT_BASE lazily (a getter, not a module-load-time
// constant), so importing it once at the top of the file and pointing the env var
// at a fresh temp directory per test is enough to keep tests isolated from each
// other and from this repo's own real ._output/ directory.
let tmpRoot;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'kgw-infra-state-'));
  process.env.KGW_FK_OUTPUT_BASE = join(tmpRoot, '._output', 'infra');
});

afterEach(() => {
  delete process.env.KGW_FK_OUTPUT_BASE;
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('InfraStateManager lifecycle', () => {
  test('load returns null when no state exists yet', async () => {
    expect(await InfraStateManager.load('demo')).toBe(null);
  });

  test('setProvisioning creates a provisioning-phase state', async () => {
    const clusters = [{ name: 'demo' }];
    const state = await InfraStateManager.setProvisioning('demo', 'eks', clusters);
    expect(state.status.phase).toBe('provisioning');
    expect(state.status.provisioned).toBe(false);
    expect(state.status.clusters).toEqual([{ name: 'demo', provisioned: false }]);
  });

  test('setProvisioned marks the state provisioned with cluster details', async () => {
    await InfraStateManager.setProvisioning('demo', 'eks', [{ name: 'demo' }]);
    const state = await InfraStateManager.setProvisioned('demo', 'eks', [
      { name: 'demo', context: 'demo-ctx', cluster: 'demo-cluster', kubeconfig: '/tmp/kc.yaml' },
    ]);
    expect(state.status.provisioned).toBe(true);
    expect(state.status.phase).toBe('provisioned');
    expect(state.status.clusters[0].context).toBe('demo-ctx');
  });

  test('setFailed records the error and preserves terraform-state-exists flag', async () => {
    await InfraStateManager.setProvisioning('demo', 'eks', [{ name: 'demo' }]);
    const state = await InfraStateManager.setFailed('demo', new Error('boom'), true);
    expect(state.status.phase).toBe('failed');
    expect(state.status.error).toBe('boom');
    expect(state.status.terraformStateExists).toBe(true);
  });

  test('needsCleanup is true when provisioned, true when failed with tf state, false otherwise', () => {
    expect(InfraStateManager.needsCleanup(null)).toBe(false);
    expect(InfraStateManager.needsCleanup({ status: { provisioned: true } })).toBe(true);
    expect(
      InfraStateManager.needsCleanup({ status: { phase: 'failed', terraformStateExists: true } }),
    ).toBe(true);
    expect(
      InfraStateManager.needsCleanup({ status: { phase: 'failed', terraformStateExists: false } }),
    ).toBe(false);
  });

  test('clear resets the state to a destroyed phase', async () => {
    await InfraStateManager.setProvisioning('demo', 'eks', [{ name: 'demo' }]);
    await InfraStateManager.clear('demo');
    const state = await InfraStateManager.load('demo');
    expect(state.status.phase).toBe('destroyed');
  });

  test('listInfraProfiles reflects every profile with saved state', async () => {
    await InfraStateManager.setProvisioning('demo-a', 'eks', [{ name: 'demo-a' }]);
    await InfraStateManager.setProvisioned('demo-a', 'eks', [{ name: 'demo-a', context: 'ctx-a' }]);
    await InfraStateManager.setProvisioning('demo-b', 'eks', [{ name: 'demo-b' }]);

    const profiles = await InfraStateManager.listInfraProfiles();
    const names = profiles.map(p => p.name).sort();
    expect(names).toEqual(['demo-a', 'demo-b']);
    expect(profiles.find(p => p.name === 'demo-a').provisioned).toBe(true);
    expect(profiles.find(p => p.name === 'demo-b').provisioned).toBe(false);
  });
});

describe('InfraStateManager kube-context matching', () => {
  test('profileMatchesKubeContext checks the provisioned clusters for a matching context', () => {
    const state = { status: { clusters: [{ name: 'demo', context: 'my-ctx' }] } };
    expect(InfraStateManager.profileMatchesKubeContext(state, 'my-ctx')).toBe(true);
    expect(InfraStateManager.profileMatchesKubeContext(state, 'other-ctx')).toBe(false);
    expect(InfraStateManager.profileMatchesKubeContext(null, 'my-ctx')).toBe(false);
  });
});
