import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import yaml from 'js-yaml';
import { FeatureManager } from '../../src/lib/feature.js';
import { KubernetesHelper } from '../../src/lib/common.js';
import { AuthJwtLocalFeature } from '../../features/auth-jwt-local/index.js';

let originalFeatures;
let originalKubectl;

beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.gatewayRef = null;
  FeatureManager.register('auth-jwt-local', AuthJwtLocalFeature);
  originalKubectl = KubernetesHelper.kubectl;
});

afterEach(() => {
  FeatureManager.features = originalFeatures;
  FeatureManager.gatewayRef = null;
  KubernetesHelper.kubectl = originalKubectl;
});

/** Finds a dry-run doc by its rendered `kind:` line. */
function findDoc(docs, kind) {
  return docs.find(doc => doc.includes(`kind: ${kind}`));
}

/**
 * Fakes a cluster holding at most one signing-key Secret: `get secret` returns it once something
 * has been applied, and every live `applyYaml` is recorded.
 */
function fakeCluster() {
  const cluster = { secretData: null, applied: [] };
  KubernetesHelper.kubectl = async args => {
    if (args[0] === 'get' && args[1] === 'secret') {
      return cluster.secretData
        ? { exitCode: 0, stdout: JSON.stringify({ data: cluster.secretData }) }
        : { exitCode: 1, stdout: '' };
    }
    throw new Error(`unexpected kubectl call in test: ${args.join(' ')}`);
  };
  KubernetesHelper.applyYaml = async content => {
    const resource = yaml.load(content);
    cluster.applied.push(resource);
    if (resource.kind === 'Secret') cluster.secretData = resource.data;
  };
  KubernetesHelper.ensureNamespace = async () => {};
  return cluster;
}

const CONFIG = { namespace: 'tour', targetRouteName: 'routing-basic' };

function jwksKeyOf(policy) {
  return policy.spec.entJWT.beforeExtAuth.providers.tour.jwks.local.key;
}

describe('AuthJwtLocalFeature.deploy', () => {
  let originalApplyYaml, originalEnsureNamespace;
  beforeEach(() => {
    originalApplyYaml = KubernetesHelper.applyYaml;
    originalEnsureNamespace = KubernetesHelper.ensureNamespace;
  });
  afterEach(() => {
    KubernetesHelper.applyYaml = originalApplyYaml;
    KubernetesHelper.ensureNamespace = originalEnsureNamespace;
  });

  test('a live deploy() does not rotate the signing key on a second call', async () => {
    const cluster = fakeCluster();
    const silent = { setText() {}, isSpinning: false };

    await FeatureManager.deploy('auth-jwt-local', CONFIG, { spinner: silent });
    expect(cluster.applied.filter(r => r.kind === 'Secret')).toHaveLength(1);
    const firstKey = jwksKeyOf(
      cluster.applied.find(r => r.kind === 'EnterpriseKgatewayTrafficPolicy'),
    );

    await FeatureManager.deploy('auth-jwt-local', CONFIG, { spinner: silent });
    // No second Secret - the existing one is read back, never regenerated.
    expect(cluster.applied.filter(r => r.kind === 'Secret')).toHaveLength(1);
    const secondKey = jwksKeyOf(
      cluster.applied.filter(r => r.kind === 'EnterpriseKgatewayTrafficPolicy')[1],
    );

    expect(secondKey).toBe(firstKey);
    const jwks = JSON.parse(secondKey);
    expect(jwks.keys[0].kty).toBe('RSA');
    expect(typeof jwks.keys[0].n).toBe('string');
    expect(jwks.keys[0].d).toBeUndefined();
  });

  test('a dry run before any key exists renders a placeholder, never a generated key or Secret', async () => {
    const cluster = fakeCluster();
    const docs = await FeatureManager.deploy('auth-jwt-local', CONFIG, { dryRun: true });

    expect(findDoc(docs, 'Secret')).toBeUndefined();
    expect(jwksKeyOf(yaml.load(findDoc(docs, 'EnterpriseKgatewayTrafficPolicy')))).toBe(
      AuthJwtLocalFeature.JWKS_KEY_PLACEHOLDER,
    );
    expect(docs.join('\n')).not.toContain('PRIVATE KEY');
    expect(docs.join('\n')).not.toContain('LS0tLS1CRUdJTi');
    expect(cluster.secretData).toBeNull();
  });

  test('the TUI sequence (dry-run preview, then live apply) never shows key material the live apply did not persist', async () => {
    const cluster = fakeCluster();
    const previewDocs = await FeatureManager.deploy('auth-jwt-local', CONFIG, { dryRun: true });
    await FeatureManager.deploy('auth-jwt-local', CONFIG, {
      spinner: { setText() {}, isSpinning: false },
    });

    const preview = jwksKeyOf(yaml.load(findDoc(previewDocs, 'EnterpriseKgatewayTrafficPolicy')));
    expect(preview).toBe(AuthJwtLocalFeature.JWKS_KEY_PLACEHOLDER);

    // Once the key exists, a preview shows exactly the enforced public key.
    const enforced = jwksKeyOf(
      cluster.applied.find(r => r.kind === 'EnterpriseKgatewayTrafficPolicy'),
    );
    const laterPreview = await FeatureManager.deploy('auth-jwt-local', CONFIG, { dryRun: true });
    expect(jwksKeyOf(yaml.load(findDoc(laterPreview, 'EnterpriseKgatewayTrafficPolicy')))).toBe(
      enforced,
    );
    expect(findDoc(laterPreview, 'Secret')).toBeUndefined();
  });

  test('targetRefs points at config.targetRouteName', async () => {
    KubernetesHelper.kubectl = async () => ({ exitCode: 1, stdout: '' });

    const docs = await FeatureManager.deploy(
      'auth-jwt-local',
      { namespace: 'tour', targetRouteName: 'routing-basic' },
      { dryRun: true },
    );

    const policy = yaml.load(findDoc(docs, 'EnterpriseKgatewayTrafficPolicy'));
    expect(policy.metadata.name).toBe('auth-jwt-local');
    expect(policy.metadata.namespace).toBe('tour');
    expect(policy.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'routing-basic' },
    ]);
    expect(policy.spec.entJWT.beforeExtAuth.providers.tour.issuer).toBe('kgw-poc.test');
    expect(policy.spec.entJWT.beforeExtAuth.providers.tour.tokenSource).toEqual({
      headers: [{ header: 'Authorization', prefix: 'Bearer ' }],
    });
  });

  test('validate() throws when targetRouteName is missing', () => {
    const feature = new AuthJwtLocalFeature('auth-jwt-local', { namespace: 'tour' });
    expect(() => feature.validate()).toThrow(/targetRouteName/);
  });

  test("readExistingPrivateKeyPem bounds its kubectl read with a timeout, so a hung process (flaky VPN/kubeconfig) can't hang it indefinitely", async () => {
    let capturedArgs;
    let capturedOptions;
    KubernetesHelper.kubectl = async (args, options) => {
      capturedArgs = args;
      capturedOptions = options;
      return { exitCode: 1, stdout: '' };
    };

    const feature = new AuthJwtLocalFeature('auth-jwt-local', {
      namespace: 'tour',
      targetRouteName: 'routing-basic',
    });
    await feature.readExistingPrivateKeyPem();

    expect(capturedArgs).toContain('--request-timeout=10s');
    expect(capturedOptions).toEqual({ ignoreError: true, timeout: 15000 });
  });
});

describe('AuthJwtLocalFeature.cleanup', () => {
  test('deletes the TrafficPolicy and the signing-key Secret', async () => {
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    const feature = new AuthJwtLocalFeature('auth-jwt-local', {
      namespace: 'tour',
      targetRouteName: 'routing-basic',
    });
    await feature.cleanup();

    expect(
      deleted.some(
        args => args.includes('EnterpriseKgatewayTrafficPolicy') && args.includes('auth-jwt-local'),
      ),
    ).toBe(true);
    expect(
      deleted.some(args => args.includes('Secret') && args.includes('auth-jwt-local-signing-key')),
    ).toBe(true);
  });
});
