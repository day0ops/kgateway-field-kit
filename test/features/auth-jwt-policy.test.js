import { test, expect, describe } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { AuthJwtPolicyFeature } from '../../features/auth-jwt-policy/index.js';

describe('AuthJwtPolicyFeature.buildReferenceGrant', () => {
  test("grants the keycloak namespace access to EnterpriseKgatewayTrafficPolicies from this feature's namespace", () => {
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', {
      realm: 'kgateway-demo',
      namespace: 'auth-jwt',
    });
    const grant = feature.buildReferenceGrant();
    expect(grant.kind).toBe('ReferenceGrant');
    expect(grant.metadata.namespace).toBe('keycloak');
    expect(grant.spec.from).toEqual([
      {
        group: 'enterprisekgateway.solo.io',
        kind: 'EnterpriseKgatewayTrafficPolicy',
        namespace: 'auth-jwt',
      },
    ]);
    expect(grant.spec.to).toEqual([{ group: '', kind: 'Service', name: 'keycloak' }]);
  });
});

describe('AuthJwtPolicyFeature.buildTrafficPolicy', () => {
  test("verifies JWTs inline via entJWT, pointing at the realm's remote JWKS endpoint", () => {
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', { realm: 'kgateway-demo' });
    const policy = feature.buildTrafficPolicy();
    expect(policy.kind).toBe('EnterpriseKgatewayTrafficPolicy');
    expect(policy.spec.targetRefs[0].name).toBe('auth-jwt-writes');

    const provider = policy.spec.entJWT.beforeExtAuth.providers.keycloak;
    expect(provider.issuer).toBe(
      'http://keycloak.keycloak.svc.cluster.local:8080/realms/kgateway-demo',
    );
    expect(provider.jwks.remote.url).toBe(
      'http://keycloak.keycloak.svc.cluster.local:8080/realms/kgateway-demo/protocol/openid-connect/certs',
    );
    expect(provider.jwks.remote.backendRef).toEqual({
      name: 'keycloak',
      namespace: 'keycloak',
      port: 8080,
    });
  });
});

describe('AuthJwtPolicyFeature.buildTrafficPolicy with requiredRole', () => {
  test('omits entRBAC entirely when requiredRole is not set (existing behavior)', () => {
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', { realm: 'kgateway-demo' });
    const policy = feature.buildTrafficPolicy();
    expect(policy.spec.entRBAC).toBeUndefined();
  });

  test('includes entRBAC in the same resource as entJWT when requiredRole is set, with a permissions block - entRBAC on a separate resource (or paired with jwtAuth instead of entJWT) never sees the verified claims and denies every request regardless of role', () => {
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', {
      realm: 'kgateway-demo',
      targetRouteName: 'routing-basic',
      requiredRole: 'demo-admin',
    });
    const policy = feature.buildTrafficPolicy();

    expect(policy.spec.entJWT.beforeExtAuth.providers.keycloak).toBeDefined();
    const rbacPolicy = policy.spec.entRBAC.policies['require-demo-admin'];
    expect(rbacPolicy.nestedClaimDelimiter).toBe('.');
    expect(rbacPolicy.permissions).toEqual({ pathPrefix: '/' });
    expect(rbacPolicy.principals).toEqual([
      {
        jwtPrincipal: {
          provider: 'keycloak',
          claims: { 'realm_access.roles': 'demo-admin' },
          matcher: 'ListContains',
        },
      },
    ]);
  });

  test('config overrides the claim path and nested claim delimiter', () => {
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', {
      realm: 'kgateway-demo',
      requiredRole: 'admins',
      claimPath: 'groups',
      nestedClaimDelimiter: '/',
    });
    const policy = feature.buildTrafficPolicy();
    const rbacPolicy = policy.spec.entRBAC.policies['require-admins'];
    expect(rbacPolicy.principals[0].jwtPrincipal.claims).toEqual({ groups: 'admins' });
    expect(rbacPolicy.nestedClaimDelimiter).toBe('/');
  });
});

describe('AuthJwtPolicyFeature.buildWriteRoute / buildWhoamiRoute', () => {
  test('buildWriteRoute targets the configured backend', () => {
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', {
      realm: 'kgateway-demo',
      backendName: 'skygate-auth',
    });
    const route = feature.buildWriteRoute();
    expect(route.metadata.name).toBe('auth-jwt-writes');
    expect(route.spec.rules[0].backendRefs).toEqual([{ name: 'skygate-auth', port: 8080 }]);
  });

  test('buildWhoamiRoute is a separate, unprotected route to the same backend', () => {
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', {
      realm: 'kgateway-demo',
      backendName: 'skygate-auth',
    });
    const route = feature.buildWhoamiRoute();
    expect(route.metadata.name).toBe('auth-jwt-whoami');
    expect(route.spec.rules[0].matches[0].path).toEqual({ type: 'Exact', value: '/v1/whoami' });
  });
});

describe('AuthJwtPolicyFeature.deploy (dry run)', () => {
  test('renders exactly four documents: TrafficPolicy, write route, whoami route, ReferenceGrant', async () => {
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', {
      realm: 'kgateway-demo',
      dryRun: true,
    });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(4);
    expect(feature._dryRunYaml[0]).toContain('kind: EnterpriseKgatewayTrafficPolicy');
    expect(feature._dryRunYaml[1]).toContain('name: auth-jwt-writes');
    expect(feature._dryRunYaml[2]).toContain('name: auth-jwt-whoami');
    expect(feature._dryRunYaml[3]).toContain('kind: ReferenceGrant');
  });
});

describe('AuthJwtPolicyFeature with targetRouteName', () => {
  test('targets the given route instead of auth-jwt-writes', () => {
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', {
      realm: 'kgateway-demo',
      targetRouteName: 'routing-basic',
    });
    const policy = feature.buildTrafficPolicy();
    expect(policy.spec.targetRefs[0].name).toBe('routing-basic');
  });

  test('deploy applies only the TrafficPolicy and ReferenceGrant - no new routes', async () => {
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', {
      realm: 'kgateway-demo',
      targetRouteName: 'routing-basic',
      dryRun: true,
    });
    await feature.deploy();
    const kinds = feature._dryRunYaml.map(doc => doc.match(/kind: (\w+)/)[1]);
    expect(kinds).toEqual(['EnterpriseKgatewayTrafficPolicy', 'ReferenceGrant']);
  });

  test('cleanup does not attempt to delete auth-jwt-writes/auth-jwt-whoami', async () => {
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', {
      realm: 'kgateway-demo',
      targetRouteName: 'routing-basic',
    });
    const deletedKinds = [];
    feature.deleteResource = async (kind, name) => deletedKinds.push(`${kind}/${name}`);
    await feature.cleanup();
    expect(deletedKinds).not.toContain('HTTPRoute/auth-jwt-writes');
    expect(deletedKinds).not.toContain('HTTPRoute/auth-jwt-whoami');
  });
});

describe('AuthJwtPolicyFeature without targetRouteName (existing behavior)', () => {
  test('still targets auth-jwt-writes and creates both routes', async () => {
    const feature = new AuthJwtPolicyFeature('auth-jwt-policy', {
      realm: 'kgateway-demo',
      dryRun: true,
    });
    expect(feature.buildTrafficPolicy().spec.targetRefs[0].name).toBe('auth-jwt-writes');
    await feature.deploy();
    const kinds = feature._dryRunYaml.map(doc => doc.match(/kind: (\w+)/)[1]);
    expect(kinds).toContain('HTTPRoute');
  });
});
