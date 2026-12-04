import { test, expect, describe } from 'bun:test';
import { AddonAdapter } from '../../src/lib/runbook-adapters/addon.js';

describe('AddonAdapter', () => {
  test('knownAddons returns the name of every addon entry in order', () => {
    const addons = [{ name: 'cert-manager' }, { name: 'keycloak' }];
    expect(AddonAdapter.knownAddons(addons)).toEqual(['cert-manager', 'keycloak']);
  });

  test("envVarsFor delegates to the named addon's sidecar with merged config", async () => {
    const vars = await AddonAdapter.envVarsFor('argocd', { name: 'argocd', namespace: 'argocd' });
    expect(vars).toEqual([
      { name: 'ARGOCD_ADMIN_PASSWORD', required: true, description: expect.any(String) },
    ]);
  });

  test("generate delegates to the named addon's sidecar, passing merged config", async () => {
    const md = await AddonAdapter.generate('aws-load-balancer-controller', {
      name: 'aws-load-balancer-controller',
      namespace: 'kube-system',
      config: { clusterName: 'demo', serviceAccountRoleArn: 'arn:aws:iam::123:role/alb' },
    });
    expect(md).toContain('clusterName=demo');
  });

  test("cleanupFor delegates to the named addon's sidecar", async () => {
    const md = await AddonAdapter.cleanupFor('argo-rollouts', {
      name: 'argo-rollouts',
      namespace: 'argo-rollouts',
    });
    expect(md).toContain('helm uninstall argo-rollouts -n argo-rollouts');
  });
});
