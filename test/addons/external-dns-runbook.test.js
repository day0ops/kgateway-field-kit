import { test, expect, describe } from 'bun:test';
import { envVarsFor, generate, cleanup } from '../../addons/external-dns/runbook.js';

describe('addons/external-dns/runbook.js', () => {
  test('envVarsFor declares CLOUDFLARE_API_TOKEN as required only for provider=cloudflare', () => {
    expect(envVarsFor({ provider: 'cloudflare' })).toEqual([
      { name: 'CLOUDFLARE_API_TOKEN', required: true, description: expect.any(String) },
    ]);
    expect(envVarsFor({ provider: 'route53' })).toEqual([]);
  });

  test('generate includes the external-dns helm repo/chart and the resolved domainFilter/provider', async () => {
    const md = await generate({
      version: '1.23.0',
      namespace: 'external-dns',
      provider: 'cloudflare',
      domainFilter: 'example.com',
      txtOwnerId: 'kgw',
    });
    expect(md).toContain(
      'helm repo add external-dns https://kubernetes-sigs.github.io/external-dns/',
    );
    expect(md).toContain('external-dns/external-dns');
    expect(md).toContain('domainFilters[0]=example.com');
    expect(md).toContain('provider.name=cloudflare');
    expect(md).toContain('${CLOUDFLARE_API_TOKEN}');
  });

  test('generate references the exported EXTERNAL_DNS_VERSION env var instead of hardcoding the resolved version', async () => {
    const md = await generate({
      version: '1.23.0',
      namespace: 'external-dns',
      provider: 'cloudflare',
      domainFilter: 'example.com',
      txtOwnerId: 'kgw',
    });
    expect(md).toContain('--version ${EXTERNAL_DNS_VERSION}');
    expect(md).not.toContain('--version 1.23.0');
  });

  test('cleanup uninstalls the helm release', () => {
    expect(cleanup({ namespace: 'external-dns' })).toContain(
      'helm uninstall external-dns -n external-dns',
    );
  });
});
