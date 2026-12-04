// test/lib/kgateway-shared-extensions.test.js
//
// The enterprise-kgateway chart enables no shared extension by default (2.4.0 ships
// `gatewayClassParametersRefs: {}`), so entJWT/entRateLimit/entWAF all depend on this install
// path wiring them explicitly.
import { test, expect, describe, afterEach } from 'bun:test';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { KgatewayManager } from '../../src/lib/kgateway.js';
import { CommandRunner } from '../../src/lib/common.js';
import { validateAgainstCrd, CRD_FIXTURE_VERSION } from './crd-schema.js';
import yaml from 'js-yaml';

const EXPECTED_SHARED_EXTENSIONS = {
  extauth: { enabled: true },
  ratelimiter: { enabled: true },
  extCache: { enabled: true },
  waf: { enabled: true },
};

describe('KgatewayManager.buildSharedExtensionsParameters', () => {
  test('enables extauth, ratelimiter, extCache, and waf under spec.kube.sharedExtensions', () => {
    const resource = KgatewayManager.buildSharedExtensionsParameters();

    expect(resource.apiVersion).toBe('enterprisekgateway.solo.io/v1alpha1');
    expect(resource.kind).toBe('EnterpriseKgatewayParameters');
    expect(resource.metadata.namespace).toBe('kgateway-system');
    expect(resource.spec.kube.sharedExtensions).toEqual(EXPECTED_SHARED_EXTENSIONS);
  });

  test('is valid against the pinned EnterpriseKgatewayParameters CRD schema', () => {
    expect(validateAgainstCrd(KgatewayManager.buildSharedExtensionsParameters())).toEqual([]);
  });

  test('the schema check rejects the pre-2.4 top-level spec.sharedExtensions shape', () => {
    const legacy = {
      ...KgatewayManager.buildSharedExtensionsParameters(),
      spec: { sharedExtensions: EXPECTED_SHARED_EXTENSIONS },
    };
    expect(validateAgainstCrd(legacy)).toContain(
      'EnterpriseKgatewayParameters.spec.sharedExtensions: unknown field',
    );
  });

  test('every profile pins the kgateway CRD version the vendored schemas were extracted from', () => {
    // Bumping a profile's kgatewayCrds.version without regenerating test/fixtures/crds (see
    // extract-schemas.js there) would let a shape change through unvalidated.
    const profilesDir = join(import.meta.dir, '../../config/profiles');
    for (const file of readdirSync(profilesDir).filter(f => f.endsWith('.yaml'))) {
      const profile = yaml.load(readFileSync(join(profilesDir, file), 'utf8'));
      expect({ file, version: String(profile.spec.kgatewayCrds.version) }).toEqual({
        file,
        version: CRD_FIXTURE_VERSION,
      });
    }
  });
});

describe('KgatewayManager.install', () => {
  let originalRun;
  let originalLicense;

  afterEach(() => {
    CommandRunner.run = originalRun;
    if (originalLicense === undefined) delete process.env.ENTERPRISE_KGATEWAY_LICENSE;
    else process.env.ENTERPRISE_KGATEWAY_LICENSE = originalLicense;
  });

  function stubCommandRunner(calls) {
    originalLicense = process.env.ENTERPRISE_KGATEWAY_LICENSE;
    delete process.env.ENTERPRISE_KGATEWAY_LICENSE;
    originalRun = CommandRunner.run;
    CommandRunner.run = async (command, args = [], options = {}) => {
      calls.push([command, args, options]);
      if (command === 'kubectl' && args.includes('get')) return { exitCode: 0, stdout: 'found' };
      return { exitCode: 0, stdout: '' };
    };
  }

  test('applies the EnterpriseKgatewayParameters resource before the Helm upgrade', async () => {
    const calls = [];
    stubCommandRunner(calls);

    await KgatewayManager.install();

    const applyCall = calls.find(
      ([command, args]) => command === 'kubectl' && args.includes('apply'),
    );
    expect(applyCall).toBeDefined();
    const applied = yaml.load(applyCall[2].input);
    expect(applied.kind).toBe('EnterpriseKgatewayParameters');
    expect(applied.spec.kube.sharedExtensions).toEqual(EXPECTED_SHARED_EXTENSIONS);

    const helmCall = calls.find(
      ([command, args]) => command === 'helm' && args.includes('upgrade'),
    );
    expect(helmCall).toBeDefined();

    const applyIndex = calls.indexOf(applyCall);
    const helmIndex = calls.indexOf(helmCall);
    expect(applyIndex).toBeLessThan(helmIndex);
  });

  test('wires the GatewayClass to the EnterpriseKgatewayParameters resource via gatewayClassParametersRefs', async () => {
    const calls = [];
    stubCommandRunner(calls);

    await KgatewayManager.install();

    const helmCall = calls.find(
      ([command, args]) => command === 'helm' && args.includes('upgrade'),
    );
    expect(helmCall[1]).toContain('--set-string');
    expect(helmCall[1]).toContain(
      'gatewayClassParametersRefs.enterprise-kgateway.name=kgw-shared-extensions',
    );
    expect(helmCall[1]).toContain(
      'gatewayClassParametersRefs.enterprise-kgateway.namespace=kgateway-system',
    );
    expect(helmCall[1]).toContain(
      'gatewayClassParametersRefs.enterprise-kgateway.group=enterprisekgateway.solo.io',
    );
    expect(helmCall[1]).toContain(
      'gatewayClassParametersRefs.enterprise-kgateway.kind=EnterpriseKgatewayParameters',
    );
  });

  test("uses the profile's gatewayClassName instead of the default when given", async () => {
    const calls = [];
    stubCommandRunner(calls);

    const originalLoadProfile = KgatewayManager.loadProfile;
    KgatewayManager.loadProfile = async () => ({
      gateway: { gatewayClassName: 'custom-gw-class' },
    });
    try {
      await KgatewayManager.install('some-profile.yaml');
    } finally {
      KgatewayManager.loadProfile = originalLoadProfile;
    }

    const helmCall = calls.find(
      ([command, args]) => command === 'helm' && args.includes('upgrade'),
    );
    expect(helmCall[1]).toContain(
      'gatewayClassParametersRefs.custom-gw-class.name=kgw-shared-extensions',
    );
  });
});
