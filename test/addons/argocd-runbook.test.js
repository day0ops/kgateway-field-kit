import { test, expect, describe } from 'bun:test';
import { spawnSync } from 'child_process';
import yaml from 'js-yaml';
import { envVarsFor, generate, cleanup } from '../../addons/argocd/runbook.js';

/** Parses every fenced ```yaml block in rendered markdown into its individual resource documents. */
function extractYamlDocs(md) {
  return [...md.matchAll(/```yaml\n([\s\S]*?)```/g)].flatMap(m => yaml.loadAll(m[1]));
}

/** The argv a shell passes to the `helm` line carrying `needle`, with `helm` replaced by printf. */
function shellArgs(md, needle) {
  const block = md.match(/```bash\n([\s\S]*?)```/g).find(b => b.includes(needle));
  // Only the install command is evaluated, never the repo setup commands before it.
  const install = block.slice(block.indexOf('helm upgrade')).replace(/```/g, '');
  const script = install.replace(/^helm upgrade /, 'printf "%s\\n" ');
  const env = { PATH: process.env.PATH, ARGOCD_ADMIN_PASSWORD: 'x', ARGOCD_VERSION: '1' };
  return spawnSync('bash', ['-c', script], { env, encoding: 'utf8' }).stdout.split('\n');
}

describe('addons/argocd/runbook.js', () => {
  test('envVarsFor declares ARGOCD_ADMIN_PASSWORD as required', () => {
    expect(envVarsFor({})).toEqual([
      { name: 'ARGOCD_ADMIN_PASSWORD', required: true, description: expect.any(String) },
    ]);
  });

  test('generate includes the argo helm repo/chart and a placeholder admin password, never a literal one', async () => {
    const md = await generate({ namespace: 'argocd', version: '10.17.1' });
    expect(md).toContain('helm repo add argo https://argoproj.github.io/argo-helm');
    expect(md).toContain('argo/argo-cd');
    expect(md).toContain('${ARGOCD_ADMIN_PASSWORD}');
  });

  test('generate references the exported ARGOCD_VERSION env var instead of hardcoding the resolved version', async () => {
    const md = await generate({ namespace: 'argocd', version: '10.17.1' });
    expect(md).toContain('--version ${ARGOCD_VERSION}');
    expect(md).not.toContain('--version 10.17.1');
  });

  test('the shell hands helm the escaped-dot server.insecure key it needs, backslash intact', async () => {
    const md = await generate({ namespace: 'argocd', version: '10.17.1' });
    expect(shellArgs(md, 'server')).toContain('configs.params.server\\.insecure=true');
  });

  test('generate never includes gitops/ApplicationSet content', async () => {
    const md = await generate({ namespace: 'argocd', version: '10.17.1' });
    expect(md.toLowerCase()).not.toContain('applicationset');
    expect(md.toLowerCase()).not.toContain('gitops');
  });

  test('cleanup uninstalls the helm release', () => {
    expect(cleanup({ namespace: 'argocd' })).toContain('helm uninstall argocd -n argocd');
  });

  test('generate includes a dedicated Gateway/HTTPRoute section when hostname is set, and neither when it is not', async () => {
    const withHostname = await generate({
      namespace: 'argocd',
      version: '10.17.1',
      hostname: '${DOMAINS_CORE_ARGOCD}',
    });
    const docs = extractYamlDocs(withHostname);

    const gateway = docs.find(d => d.kind === 'Gateway');
    expect(gateway.metadata).toEqual(
      expect.objectContaining({ name: 'argocd-gateway', namespace: 'argocd' }),
    );
    expect(gateway.spec.listeners[0].hostname).toBe('${DOMAINS_CORE_ARGOCD}');

    const httpRoute = docs.find(d => d.kind === 'HTTPRoute');
    expect(httpRoute.metadata).toEqual({ name: 'argocd-server', namespace: 'argocd' });
    expect(httpRoute.spec.parentRefs).toEqual([{ name: 'argocd-gateway', namespace: 'argocd' }]);
    expect(httpRoute.spec.hostnames).toEqual(['${DOMAINS_CORE_ARGOCD}']);
    expect(httpRoute.spec.rules).toEqual([
      { backendRefs: [{ name: 'argocd-server', namespace: 'argocd', port: 80 }] },
    ]);

    const withoutHostname = await generate({ namespace: 'argocd', version: '10.17.1' });
    expect(withoutHostname).not.toContain('kind: Gateway');
    expect(withoutHostname).not.toContain('kind: HTTPRoute');
  });
});
