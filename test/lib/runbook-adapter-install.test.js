import { test, expect, describe } from 'bun:test';
import { execaSync } from 'execa';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';
import { InstallAdapter } from '../../src/lib/runbook-adapters/install.js';
import { KgatewayManager } from '../../src/lib/kgateway.js';
import { validateAgainstCrd } from './crd-schema.js';

const PROFILE = {
  kgateway: {
    version: '2.4.0',
    ociRegistry: 'oci://us-docker.pkg.dev/solo-public/enterprise-kgateway/charts',
    chart: 'enterprise-kgateway',
  },
  gatewayApi: { version: 'v1.6.1', channel: 'standard' },
  skygateGateway: { hostnames: ['${DOMAINS_APP_SKYGATE}'], includeHttpListener: true },
  addons: [{ name: 'cert-manager', namespace: 'cert-manager', version: '1.21.3' }],
};

describe('InstallAdapter.envVarsFor', () => {
  test('declares ENTERPRISE_KGATEWAY_LICENSE as required', async () => {
    expect(await InstallAdapter.envVarsFor(PROFILE)).toContainEqual({
      name: 'ENTERPRISE_KGATEWAY_LICENSE',
      required: true,
      description: expect.any(String),
    });
  });

  test("includes every declared addon's own required env vars, deduped by name", async () => {
    const profileWithCredentialedAddon = {
      ...PROFILE,
      addons: [
        {
          name: 'cert-manager',
          namespace: 'cert-manager',
          version: '1.21.3',
          config: { letsencrypt: { enabled: true, provider: 'cloudflare' } },
        },
      ],
    };
    const vars = await InstallAdapter.envVarsFor(profileWithCredentialedAddon);
    expect(vars).toContainEqual({
      name: 'CLOUDFLARE_API_TOKEN',
      required: true,
      description: expect.any(String),
    });
    const names = vars.map(v => v.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('InstallAdapter.envExportsFor', () => {
  test('exports KGATEWAY_VERSION and GATEWAY_API_VERSION with the resolved literal values', async () => {
    const exports = await InstallAdapter.envExportsFor(PROFILE);
    expect(exports).toContainEqual({ key: 'KGATEWAY_VERSION', value: '2.4.0', group: 'versions' });
    expect(exports).toContainEqual({
      key: 'GATEWAY_API_VERSION',
      value: 'v1.6.1',
      group: 'versions',
    });
    expect(exports).toContainEqual({
      key: 'KGATEWAY_CRDS_VERSION',
      value: '2.4.0',
      group: 'versions',
    });
  });

  test("also includes every declared addon's own exports", async () => {
    const exports = await InstallAdapter.envExportsFor(PROFILE);
    expect(exports).toContainEqual({
      key: 'CERT_MANAGER_VERSION',
      value: '1.21.3',
      group: 'versions',
    });
  });
});

describe('InstallAdapter.generate', () => {
  test('includes the kgateway and CRDs helm installs with the resolved registry, referencing the exported version env vars instead of hardcoding the resolved versions', async () => {
    const md = await InstallAdapter.generate(PROFILE, {});
    expect(md).toContain(
      'oci://us-docker.pkg.dev/solo-public/enterprise-kgateway/charts/enterprise-kgateway',
    );
    expect(md).toContain('--version ${KGATEWAY_VERSION}');
    expect(md).toContain('--version ${KGATEWAY_CRDS_VERSION}');
    expect(md).toContain('${GATEWAY_API_VERSION}');
    expect(md).not.toContain('--version 2.4.0');
    expect(md).not.toContain('download/v1.6.1/');
  });

  test('still shows the real resolved literal versions in the Component Versions quick-reference table', async () => {
    const md = await InstallAdapter.generate(PROFILE, {});
    expect(md).toContain('| kgateway | `2.4.0` |');
    expect(md).toContain('| Gateway API | `v1.6.1` (standard) |');
  });

  test('includes the dedicated skygate-gateway Gateway with its genericized hostname when the profile declares one', async () => {
    const md = await InstallAdapter.generate(PROFILE, {});
    expect(md).toContain('skygate-gateway');
    expect(md).toContain('${DOMAINS_APP_SKYGATE}');
  });

  test('omits the skygate-gateway section entirely when the profile declares no skygateGateway.hostnames', async () => {
    const md = await InstallAdapter.generate({ ...PROFILE, skygateGateway: undefined }, {});
    expect(md).not.toContain('skygate-gateway');
  });

  test("includes every addon's section", async () => {
    const md = await InstallAdapter.generate(PROFILE, {});
    expect(md).toContain('cert-manager');
    expect(md).toContain('helm repo add jetstack');
  });

  test('includes the base kgw-gateway Gateway regardless of whether skygateGateway is set', async () => {
    const withSkygate = await InstallAdapter.generate(PROFILE, {});
    expect(withSkygate).toContain('kgw-gateway');

    const withoutSkygate = await InstallAdapter.generate(
      { ...PROFILE, skygateGateway: undefined },
      {},
    );
    expect(withoutSkygate).toContain('kgw-gateway');
  });

  test('includes the EnterpriseKgatewayParameters apply and wires it via gatewayClassParametersRefs, matching KgatewayManager.install()', async () => {
    const md = await InstallAdapter.generate(PROFILE, {});
    const rendered = yaml.load(md.match(/<<'EOF'\n([\s\S]*?)\nEOF/)[1]);
    expect(rendered).toEqual(KgatewayManager.buildSharedExtensionsParameters());
    expect(validateAgainstCrd(rendered)).toEqual([]);
    expect(md).toContain(
      '--set-string gatewayClassParametersRefs.enterprise-kgateway.group=enterprisekgateway.solo.io',
    );
    expect(md).toContain(
      '--set-string gatewayClassParametersRefs.enterprise-kgateway.kind=EnterpriseKgatewayParameters',
    );
    expect(md).toContain(
      '--set-string gatewayClassParametersRefs.enterprise-kgateway.name=kgw-shared-extensions',
    );
    expect(md).toContain(
      '--set-string gatewayClassParametersRefs.enterprise-kgateway.namespace=kgateway-system',
    );
  });

  test('wires gatewayClassParametersRefs to a custom gatewayClassName when the profile declares one', async () => {
    const md = await InstallAdapter.generate(
      { ...PROFILE, gateway: { gatewayClassName: 'custom-gw-class' } },
      {},
    );
    expect(md).toContain(
      '--set-string gatewayClassParametersRefs.custom-gw-class.name=kgw-shared-extensions',
    );
  });
});

describe('InstallAdapter module compatibility', () => {
  test("envVarsFor/generate run under plain Node, not only Bun's synchronous-require()-friendly runtime", () => {
    const installPath = fileURLToPath(
      new URL('../../src/lib/runbook-adapters/install.js', import.meta.url),
    );
    const dir = mkdtempSync(join(tmpdir(), 'kgw-install-node-check-'));
    const scriptPath = join(dir, 'check.mjs');
    writeFileSync(
      scriptPath,
      [
        `import { InstallAdapter } from ${JSON.stringify(installPath)};`,
        `const profile = ${JSON.stringify(PROFILE)};`,
        'const vars = await InstallAdapter.envVarsFor(profile);',
        "if (!vars.some(v => v.name === 'ENTERPRISE_KGATEWAY_LICENSE')) throw new Error('missing license var');",
        'const md = await InstallAdapter.generate(profile, {});',
        "if (!md.includes('skygate-gateway')) throw new Error('missing skygate-gateway section');",
        "console.log('NODE_CHECK_OK');",
      ].join('\n'),
    );
    try {
      const result = execaSync('node', [scriptPath]);
      expect(result.stdout).toContain('NODE_CHECK_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
