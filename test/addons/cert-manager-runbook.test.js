import { test, expect, describe } from 'bun:test';
import { envVarsFor, generate, cleanup } from '../../addons/cert-manager/runbook.js';

describe('addons/cert-manager/runbook.js', () => {
  test('envVarsFor declares CLOUDFLARE_API_TOKEN as required only when letsencrypt.provider is cloudflare', () => {
    expect(envVarsFor({ letsencrypt: { enabled: true, provider: 'cloudflare' } })).toEqual([
      { name: 'CLOUDFLARE_API_TOKEN', required: true, description: expect.any(String) },
    ]);
    expect(envVarsFor({ letsencrypt: { enabled: true, provider: 'route53' } })).toEqual([]);
    expect(envVarsFor({})).toEqual([]);
  });

  test('generate includes the jetstack helm repo, chart, and gatewayAPI.enabled flag', async () => {
    const md = await generate({ version: '1.21.3', namespace: 'cert-manager' });
    expect(md).toContain('helm repo add jetstack https://charts.jetstack.io');
    expect(md).toContain('jetstack/cert-manager');
    expect(md).toContain('config.gatewayAPI.enabled=true');
    expect(md).toContain('selfsigned-issuer');
  });

  test('generate references the exported CERT_MANAGER_VERSION env var instead of hardcoding the resolved version', async () => {
    const md = await generate({ version: '1.21.3', namespace: 'cert-manager' });
    expect(md).toContain('--version ${CERT_MANAGER_VERSION}');
    expect(md).toContain('/v${CERT_MANAGER_VERSION}/cert-manager.crds.yaml');
    expect(md).not.toContain('--version 1.21.3');
    expect(md).not.toContain('/v1.21.3/');
  });

  test("generate includes the Let's Encrypt cloudflare ClusterIssuer and a CLOUDFLARE_API_TOKEN placeholder, never a literal token", async () => {
    const md = await generate({
      version: '1.21.3',
      namespace: 'cert-manager',
      letsencrypt: { enabled: true, provider: 'cloudflare', email: 'demo@solo.io' },
    });
    expect(md).toContain('letsencrypt-dns');
    expect(md).toContain('${CLOUDFLARE_API_TOKEN}');
    expect(md).not.toContain(process.env.CLOUDFLARE_API_TOKEN || '__never__');
  });

  test("generate defaults the DNS-01 ClusterIssuer to the Let's Encrypt staging ACME server", async () => {
    const md = await generate({
      version: '1.21.3',
      namespace: 'cert-manager',
      letsencrypt: { enabled: true, provider: 'cloudflare', email: 'demo@solo.io' },
    });
    expect(md).toContain('https://acme-staging-v02.api.letsencrypt.org/directory');
    expect(md).not.toContain('https://acme-v02.api.letsencrypt.org/directory');
  });

  test('generate uses the production ACME server only when staging is explicitly disabled', async () => {
    const md = await generate({
      version: '1.21.3',
      namespace: 'cert-manager',
      letsencrypt: { enabled: true, provider: 'cloudflare', email: 'demo@solo.io', staging: false },
    });
    expect(md).toContain('https://acme-v02.api.letsencrypt.org/directory');
    expect(md).not.toContain('https://acme-staging-v02.api.letsencrypt.org/directory');
  });

  test('generate omits the DNS-01 ClusterIssuer and Cloudflare secret command when letsencrypt.enabled but no email is configured', async () => {
    const md = await generate({
      version: '1.21.3',
      namespace: 'cert-manager',
      letsencrypt: { enabled: true, provider: 'cloudflare' },
    });
    expect(md).not.toContain('letsencrypt-dns');
    expect(md).not.toContain('kubectl create secret generic cert-manager-cloudflare-api-token');
    expect(md).toContain('selfsigned-issuer');
  });

  test('cleanup uninstalls the helm release and deletes both ClusterIssuers', () => {
    const md = cleanup({ namespace: 'cert-manager' });
    expect(md).toContain('helm uninstall cert-manager -n cert-manager');
    expect(md).toContain('selfsigned-issuer');
    expect(md).toContain('letsencrypt-dns');
  });
});
