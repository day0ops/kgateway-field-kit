import { test, expect, describe } from 'bun:test';
import { envVarsFor, generate, cleanup } from '../../addons/argo-rollouts/runbook.js';

describe('addons/argo-rollouts/runbook.js', () => {
  test('envVarsFor declares no required env vars', () => {
    expect(envVarsFor({})).toEqual([]);
  });

  test('generate includes the argo helm repo, chart, and the Gateway API traffic-router plugin location', async () => {
    const md = await generate({ namespace: 'argo-rollouts', version: '2.43.0' });
    expect(md).toContain('helm repo add argo https://argoproj.github.io/argo-helm');
    expect(md).toContain('argo/argo-rollouts');
    expect(md).toContain('gatewayapi-plugin-linux-amd64');
  });

  test('generate references the exported ARGO_ROLLOUTS_VERSION env var instead of hardcoding the resolved version', async () => {
    const md = await generate({ namespace: 'argo-rollouts', version: '2.43.0' });
    expect(md).toContain('--version ${ARGO_ROLLOUTS_VERSION}');
    expect(md).not.toContain('--version 2.43.0');
  });

  test('cleanup uninstalls the helm release', () => {
    expect(cleanup({ namespace: 'argo-rollouts' })).toContain(
      'helm uninstall argo-rollouts -n argo-rollouts',
    );
  });
});
