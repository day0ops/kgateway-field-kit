import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { RoutingMtlsMultiTenantFeature } from '../../features/routing-mtls-multi-tenant/index.js';
import { validateAgainstCrd } from './crd-schema.js';

const TENANTS = [
  { name: 'a', hostname: 'a.tour.kgw-poc.test' },
  { name: 'b', hostname: 'b.tour.kgw-poc.test' },
  { name: 'c', hostname: 'c.tour.kgw-poc.test' },
];

let originalFeatures;

beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.gatewayRef = null;
  FeatureManager.register('routing-mtls-multi-tenant', RoutingMtlsMultiTenantFeature);
});

afterEach(() => {
  FeatureManager.features = originalFeatures;
  FeatureManager.gatewayRef = null;
});

describe('RoutingMtlsMultiTenantFeature.deploy (dry run)', () => {
  test('builds one CA/client-cert pair per tenant', async () => {
    const docs = await FeatureManager.deploy(
      'routing-mtls-multi-tenant',
      { namespace: 'tour', instanceName: 'mtls-mt', tenants: TENANTS, backendName: 'backend' },
      { dryRun: true },
    );

    const caIssuers = docs.filter(d => d.includes('kind: Issuer') && d.includes('selfSigned: {}'));
    expect(caIssuers.length).toBe(3);
    expect(caIssuers[0]).toContain('name: mtls-mt-a-ca-issuer');
    expect(caIssuers[1]).toContain('name: mtls-mt-b-ca-issuer');
    expect(caIssuers[2]).toContain('name: mtls-mt-c-ca-issuer');

    const caCerts = docs.filter(d => d.includes('kind: Certificate') && d.includes('isCA: true'));
    expect(caCerts.length).toBe(3);
    expect(caCerts[0]).toContain('name: mtls-mt-a-ca-cert');
    expect(caCerts[0]).toContain('secretName: mtls-mt-a-ca');
    expect(caCerts[1]).toContain('name: mtls-mt-b-ca-cert');
    expect(caCerts[1]).toContain('secretName: mtls-mt-b-ca');
    expect(caCerts[2]).toContain('name: mtls-mt-c-ca-cert');
    expect(caCerts[2]).toContain('secretName: mtls-mt-c-ca');

    const clientIssuers = docs.filter(d => d.includes('kind: Issuer') && d.includes('ca:'));
    expect(clientIssuers.length).toBe(3);
    expect(clientIssuers[0]).toContain('name: mtls-mt-a-client-issuer');
    expect(clientIssuers[0]).toContain('secretName: mtls-mt-a-ca');
    expect(clientIssuers[1]).toContain('name: mtls-mt-b-client-issuer');
    expect(clientIssuers[1]).toContain('secretName: mtls-mt-b-ca');
    expect(clientIssuers[2]).toContain('name: mtls-mt-c-client-issuer');
    expect(clientIssuers[2]).toContain('secretName: mtls-mt-c-ca');

    const clientCerts = docs.filter(
      d =>
        d.includes('kind: Certificate') && !d.includes('isCA: true') && d.includes('client-cert'),
    );
    expect(clientCerts.length).toBe(3);
    expect(clientCerts[0]).toContain('name: mtls-mt-a-client-cert');
    expect(clientCerts[0]).toContain('secretName: mtls-mt-a-client');
    expect(clientCerts[0]).toContain('name: mtls-mt-a-client-issuer');
    expect(clientCerts[1]).toContain('name: mtls-mt-b-client-cert');
    expect(clientCerts[2]).toContain('name: mtls-mt-c-client-cert');
  });

  test('builds one Gateway with 3 listeners and one ListenerPolicy per listener, targeted by sectionName', async () => {
    const docs = await FeatureManager.deploy(
      'routing-mtls-multi-tenant',
      { namespace: 'tour', instanceName: 'mtls-mt', tenants: TENANTS, backendName: 'backend' },
      { dryRun: true },
    );

    const gateway = docs.find(d => d.includes('kind: Gateway'));
    expect(gateway).toBeDefined();
    expect(gateway).toContain('name: mtls-mt-gateway');
    expect((gateway.match(/protocol: HTTPS/g) || []).length).toBe(3);
    expect(gateway).toContain('hostname: a.tour.kgw-poc.test');
    expect(gateway).toContain('hostname: b.tour.kgw-poc.test');
    expect(gateway).toContain('hostname: c.tour.kgw-poc.test');
    // No Gateway-level default client cert validation - each tenant's CA is enforced per-listener instead.
    expect(gateway).not.toContain('clientCertificateValidation');
    expect(gateway).not.toContain('validation:');

    const listenerPolicies = docs.filter(d => d.includes('kind: ListenerPolicy'));
    expect(listenerPolicies.length).toBe(3);

    expect(listenerPolicies[0]).toContain('name: mtls-mt-a-listener-policy');
    expect(listenerPolicies[0]).toContain('sectionName: https-0');
    expect(listenerPolicies[0]).toContain('name: mtls-mt-gateway');
    expect(listenerPolicies[0]).toContain('mode: Require');
    expect(listenerPolicies[0]).toContain('name: mtls-mt-a-ca');
    expect(listenerPolicies[0]).not.toContain('mtls-mt-b-ca');
    expect(listenerPolicies[0]).not.toContain('mtls-mt-c-ca');

    expect(listenerPolicies[1]).toContain('name: mtls-mt-b-listener-policy');
    expect(listenerPolicies[1]).toContain('sectionName: https-1');
    expect(listenerPolicies[1]).toContain('name: mtls-mt-b-ca');
    expect(listenerPolicies[1]).not.toContain('mtls-mt-a-ca');
    expect(listenerPolicies[1]).not.toContain('mtls-mt-c-ca');

    expect(listenerPolicies[2]).toContain('name: mtls-mt-c-listener-policy');
    expect(listenerPolicies[2]).toContain('sectionName: https-2');
    expect(listenerPolicies[2]).toContain('name: mtls-mt-c-ca');
    expect(listenerPolicies[2]).not.toContain('mtls-mt-a-ca');
    expect(listenerPolicies[2]).not.toContain('mtls-mt-b-ca');

    const httpRoutes = docs.filter(d => d.includes('kind: HTTPRoute'));
    expect(httpRoutes.length).toBe(3);
    expect(httpRoutes[0]).toContain('sectionName: https-0');
    expect(httpRoutes[0]).toContain('a.tour.kgw-poc.test');
    expect(httpRoutes[1]).toContain('sectionName: https-1');
    expect(httpRoutes[1]).toContain('b.tour.kgw-poc.test');
    expect(httpRoutes[2]).toContain('sectionName: https-2');
    expect(httpRoutes[2]).toContain('c.tour.kgw-poc.test');

    expect(FeatureManager.gatewayRef).toBeNull();
  });

  test('every per-tenant ListenerPolicy is valid against the pinned ListenerPolicy CRD schema', () => {
    const feature = new RoutingMtlsMultiTenantFeature('routing-mtls-multi-tenant', {
      namespace: 'tour',
      instanceName: 'mtls-mt',
      tenants: [
        { name: 'a', hostname: 'a.tour' },
        { name: 'b', hostname: 'b.tour' },
      ],
      backendName: 'backend',
    });
    for (const [i, tenant] of feature.tenants.entries()) {
      expect(validateAgainstCrd(feature.buildListenerPolicy(tenant, i))).toEqual([]);
    }
  });
});

describe('RoutingMtlsMultiTenantFeature.cleanup', () => {
  async function recordCleanup(overrides = {}) {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(`${args[1]}/${args[2]}`);
      return { stdout: '', exitCode: 0 };
    };
    try {
      const config = {
        namespace: 'tour',
        instanceName: 'mtls-mt',
        tenants: TENANTS,
        backendName: 'backend',
        ...overrides,
      };
      await new RoutingMtlsMultiTenantFeature('routing-mtls-multi-tenant', config).cleanup();
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
    return deleted;
  }

  const tenantChain = t => [
    `Certificate/mtls-mt-${t}-client-cert`,
    `Secret/mtls-mt-${t}-client`,
    `Issuer/mtls-mt-${t}-client-issuer`,
    `Certificate/mtls-mt-${t}-ca-cert`,
    `Secret/mtls-mt-${t}-ca`,
    `Issuer/mtls-mt-${t}-ca-issuer`,
  ];

  test('deletes routes and policies first, then each tenant chain leaf to root', async () => {
    // The dedicated Gateway itself and its own gateway-shim Certificates/Secrets are skipped
    // by default (force: false) - deleting the Gateway means a recreate gets a new
    // LoadBalancer IP, and a real ACME issuer is slow/rate-limited to re-issue. Each tenant's
    // self-signed mTLS CA chain is always removed regardless of force.
    expect(await recordCleanup()).toEqual([
      'HTTPRoute/mtls-mt-a',
      'HTTPRoute/mtls-mt-b',
      'HTTPRoute/mtls-mt-c',
      'ListenerPolicy/mtls-mt-a-listener-policy',
      'ListenerPolicy/mtls-mt-b-listener-policy',
      'ListenerPolicy/mtls-mt-c-listener-policy',
      ...['a', 'b', 'c'].flatMap(tenantChain),
    ]);
  });

  test("force: true also deletes the dedicated Gateway's own per-hostname Certificates/Secrets", async () => {
    expect(await recordCleanup({ force: true })).toEqual([
      'HTTPRoute/mtls-mt-a',
      'HTTPRoute/mtls-mt-b',
      'HTTPRoute/mtls-mt-c',
      'ListenerPolicy/mtls-mt-a-listener-policy',
      'ListenerPolicy/mtls-mt-b-listener-policy',
      'ListenerPolicy/mtls-mt-c-listener-policy',
      'Gateway/mtls-mt-gateway',
      ...[0, 1, 2].flatMap(i => [
        `Certificate/mtls-mt-gateway-${i}-tls`,
        `Secret/mtls-mt-gateway-${i}-tls`,
      ]),
      ...['a', 'b', 'c'].flatMap(tenantChain),
    ]);
  });

  test("never deletes a tenant's CA Secret before the ListenerPolicy or Issuer that references it", async () => {
    const deleted = await recordCleanup();
    for (const t of ['a', 'b', 'c']) {
      const caSecretAt = deleted.indexOf(`Secret/mtls-mt-${t}-ca`);
      expect(deleted.indexOf(`ListenerPolicy/mtls-mt-${t}-listener-policy`)).toBeLessThan(
        caSecretAt,
      );
      expect(deleted.indexOf(`Issuer/mtls-mt-${t}-client-issuer`)).toBeLessThan(caSecretAt);
    }
  });
});

describe('RoutingMtlsMultiTenantFeature.validate', () => {
  test('throws when tenants is missing', () => {
    const feature = new RoutingMtlsMultiTenantFeature('routing-mtls-multi-tenant', {
      namespace: 'tour',
      backendName: 'backend',
    });
    expect(() => feature.validate()).toThrow();
  });

  test('throws when backendName is missing', () => {
    const feature = new RoutingMtlsMultiTenantFeature('routing-mtls-multi-tenant', {
      namespace: 'tour',
      tenants: TENANTS,
    });
    expect(() => feature.validate()).toThrow();
  });
});
