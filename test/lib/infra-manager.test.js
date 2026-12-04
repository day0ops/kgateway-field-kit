// test/lib/infra-manager.test.js
import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { InfraManager } from '../../src/lib/infra-manager.js';
import { InfraStateManager } from '../../src/lib/infra-state.js';
import {
  registerProvisionerRunner,
  TerraformCloudRunner,
} from '../../src/lib/provisioner-runners/index.js';

let tmpRoot;
let infraDir;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'kgw-infra-manager-'));
  process.env.KGW_FK_OUTPUT_BASE = join(tmpRoot, '._output', 'infra');
  infraDir = mkdtempSync(join(tmpdir(), 'kgw-infra-dir-'));
  process.env.KGW_FK_INFRA_DIR = infraDir;

  writeFileSync(
    join(infraDir, 'demo.yaml'),
    [
      'apiVersion: kgateway.demo/v1',
      'kind: InfraProfile',
      'metadata:',
      '  name: demo',
      'spec:',
      '  provider: eks',
      '  clusters:',
      '    - name: demo',
      '      role: management',
      '',
    ].join('\n'),
  );
});

afterEach(() => {
  delete process.env.KGW_FK_OUTPUT_BASE;
  delete process.env.KGW_FK_INFRA_DIR;
  rmSync(tmpRoot, { recursive: true, force: true });
  rmSync(infraDir, { recursive: true, force: true });
});

describe('InfraManager.checkConflicts', () => {
  test('does not throw when re-provisioning the same profile with the same cluster names', async () => {
    await InfraStateManager.setProvisioning('demo', 'eks', [{ name: 'demo' }]);
    await InfraStateManager.setProvisioned('demo', 'eks', [{ name: 'demo', context: 'ctx' }]);

    const manager = new InfraManager('demo');
    await expect(manager.checkConflicts(['demo'])).resolves.toBeUndefined();
  });

  test('throws when a cluster name is already provisioned under a different profile', async () => {
    await InfraStateManager.setProvisioning('other-profile', 'eks', [{ name: 'shared-name' }]);
    await InfraStateManager.setProvisioned('other-profile', 'eks', [
      { name: 'shared-name', context: 'ctx' },
    ]);

    const manager = new InfraManager('demo');
    await expect(manager.checkConflicts(['shared-name'])).rejects.toThrow(/Cluster name conflict/);
  });

  test('throws when re-provisioning the same profile with different cluster names', async () => {
    await InfraStateManager.setProvisioning('demo', 'eks', [{ name: 'old-name' }]);
    await InfraStateManager.setProvisioned('demo', 'eks', [{ name: 'old-name', context: 'ctx' }]);

    const manager = new InfraManager('demo');
    await expect(manager.checkConflicts(['new-name'])).rejects.toThrow(
      /already provisioned with different cluster names/,
    );
  });
});

describe('InfraManager.status', () => {
  test('reports pending with the profile-defined cluster count when nothing is provisioned yet', async () => {
    const manager = new InfraManager('demo');
    const status = await manager.status();
    expect(status.phase).toBe('pending');
    expect(status.provisioned).toBe(false);
    expect(status.defined).toBe(1);
    expect(status.provider).toBe('eks');
  });

  test('reflects a provisioned state', async () => {
    await InfraStateManager.setProvisioning('demo', 'eks', [{ name: 'demo' }]);
    await InfraStateManager.setProvisioned('demo', 'eks', [{ name: 'demo', context: 'demo-ctx' }]);

    const manager = new InfraManager('demo');
    const status = await manager.status();
    expect(status.phase).toBe('provisioned');
    expect(status.provisioned).toBe(true);
    expect(status.clusters[0].context).toBe('demo-ctx');
  });
});

describe('InfraManager.nodeSleep', () => {
  afterEach(() => {
    registerProvisionerRunner('eks', TerraformCloudRunner);
  });

  test('delegates to the provisioner runner with the synthetic cluster shape and options', async () => {
    let received;
    class FakeRunner {
      constructor(profileName, clusters) {
        received = { profileName, clusters };
      }
      async nodeSleep(action, options) {
        received.action = action;
        received.options = options;
      }
    }
    registerProvisionerRunner('eks', FakeRunner);

    const manager = new InfraManager('demo');
    await manager.nodeSleep('sleep', { clusterIndex: 0, dryRun: true });

    expect(received.profileName).toBe('demo');
    expect(received.clusters).toEqual([
      { name: 'demo', context: 'auto', provisioner: { type: 'eks', region: null } },
    ]);
    expect(received.action).toBe('sleep');
    expect(received.options).toEqual({ clusterIndex: 0, dryRun: true });
  });
});

describe('InfraManager.list', () => {
  test('lists infra profiles defined under KGW_FK_INFRA_DIR with their state', async () => {
    await InfraStateManager.setProvisioning('demo', 'eks', [{ name: 'demo' }]);
    await InfraStateManager.setProvisioned('demo', 'eks', [{ name: 'demo', context: 'demo-ctx' }]);

    const profiles = await InfraManager.list();
    expect(profiles.map(p => p.name)).toEqual(['demo']);
    expect(profiles[0].provider).toBe('eks');
    expect(profiles[0].provisioned).toBe(true);
  });
});
