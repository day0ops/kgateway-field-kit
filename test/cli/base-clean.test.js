// test/cli/base-clean.test.js
import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { applyInfraBindingForProfile } from '../../src/cli.js';
import { KubernetesHelper } from '../../src/lib/common.js';
import { InfraStateManager } from '../../src/lib/infra-state.js';

let tmpRoot;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'kgw-base-clean-'));
  process.env.KGW_FK_OUTPUT_BASE = join(tmpRoot, '._output', 'infra');
  KubernetesHelper.setDefaultContext(null);
});

afterEach(() => {
  delete process.env.KGW_FK_OUTPUT_BASE;
  KubernetesHelper.setDefaultContext(null);
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('applyInfraBindingForProfile', () => {
  test('resolves a profile-declared infra binding via the same path as baseInstallAction, and applies its kube context', async () => {
    // Cluster must be named 'demo' - the eks-enterprise-kgateway-complete profile's
    // addons[] resolve {{infra.clusters.demo.*}} templates while loading.
    await InfraStateManager.setProvisioning('eks-single-cluster', 'eks', [{ name: 'demo' }]);
    await InfraStateManager.setProvisioned('eks-single-cluster', 'eks', [
      {
        name: 'demo',
        context: 'eks-single-cluster-ctx',
        cluster: 'demo-cluster',
        iam: { albControllerRoleArn: 'arn:aws:iam::123456789012:role/alb-controller' },
      },
    ]);

    const resolved = await applyInfraBindingForProfile('eks-enterprise-kgateway-complete', null);

    expect(resolved).toBe('eks-single-cluster');
    expect(KubernetesHelper.getDefaultContext()).toBe('eks-single-cluster-ctx');
  });

  test('an explicit --infra flag overrides the profile-declared binding', async () => {
    // The profile still loads (and resolves its {{infra.clusters.demo.*}} addon templates)
    // against its own declared infra before the cliInfraFlag override is applied below.
    await InfraStateManager.setProvisioning('eks-single-cluster', 'eks', [{ name: 'demo' }]);
    await InfraStateManager.setProvisioned('eks-single-cluster', 'eks', [
      {
        name: 'demo',
        context: 'eks-single-cluster-ctx',
        cluster: 'demo-cluster',
        iam: { albControllerRoleArn: 'arn:aws:iam::123456789012:role/alb-controller' },
      },
    ]);

    const resolved = await applyInfraBindingForProfile(
      'eks-enterprise-kgateway-complete',
      'other-infra',
    );
    expect(resolved).toBe('other-infra');
  });

  test('skips gracefully (no throw) when the profile cannot be found locally', async () => {
    const resolved = await applyInfraBindingForProfile('no-such-profile', null);
    expect(resolved).toBe(null);
  });

  test('skips gracefully (no throw) when no profile name is given', async () => {
    const resolved = await applyInfraBindingForProfile(null, null);
    expect(resolved).toBe(null);
  });
});
