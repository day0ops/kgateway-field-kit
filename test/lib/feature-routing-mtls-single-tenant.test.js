import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { RoutingMtlsSingleTenantFeature } from '../../features/routing-mtls-single-tenant/index.js';
import { validateAgainstCrd } from './crd-schema.js';
import yaml from 'js-yaml';

let originalFeatures;

beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.gatewayRef = null;
  FeatureManager.register('routing-mtls-single-tenant', RoutingMtlsSingleTenantFeature);
});

afterEach(() => {
  FeatureManager.features = originalFeatures;
  FeatureManager.gatewayRef = null;
});

describe('RoutingMtlsSingleTenantFeature.deploy (dry run)', () => {
  test('deploys a self-signed CA, a client certificate, and a Gateway requiring client certs', async () => {
    const docs = await FeatureManager.deploy(
      'routing-mtls-single-tenant',
      {
        namespace: 'tour',
        instanceName: 'mtls-demo',
        hostname: 'mtls.tour.kgw-poc.test',
        backendName: 'backend',
      },
      { dryRun: true },
    );

    expect(docs.length).toBe(7);

    expect(docs[0]).toContain('kind: Issuer');
    expect(docs[0]).toContain('name: mtls-demo-ca-issuer');
    expect(docs[0]).toContain('selfSigned: {}');

    expect(docs[1]).toContain('kind: Certificate');
    expect(docs[1]).toContain('name: mtls-demo-ca-cert');
    expect(docs[1]).toContain('isCA: true');
    expect(docs[1]).toContain('secretName: mtls-demo-ca');
    expect(docs[1]).toContain('name: mtls-demo-ca-issuer');

    expect(docs[2]).toContain('kind: Issuer');
    expect(docs[2]).toContain('name: mtls-demo-client-issuer');
    expect(docs[2]).toContain('secretName: mtls-demo-ca');

    expect(docs[3]).toContain('kind: Certificate');
    expect(docs[3]).toContain('name: mtls-demo-client-cert');
    expect(docs[3]).toContain('secretName: mtls-demo-client');
    expect(docs[3]).toContain('name: mtls-demo-client-issuer');
    expect(docs[3]).not.toContain('isCA: true');

    expect(docs[4]).toContain('kind: Gateway');
    expect(docs[4]).toContain('name: mtls-demo-gateway');
    expect(yaml.load(docs[4]).spec.tls).toBeUndefined();

    const listenerPolicy = yaml.load(docs[5]);
    expect(listenerPolicy.kind).toBe('ListenerPolicy');
    expect(listenerPolicy.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'Gateway', name: 'mtls-demo-gateway' },
    ]);
    expect(listenerPolicy.spec.default.clientCertificateValidation).toEqual({
      mode: 'Require',
      caCertificateRefs: [{ name: 'mtls-demo-ca', kind: 'Secret', group: '' }],
    });

    expect(docs[6]).toContain('kind: HTTPRoute');
    expect(docs[6]).toContain('mtls.tour.kgw-poc.test');
    expect(docs[6]).toContain('name: backend');

    expect(FeatureManager.gatewayRef).toBeNull();
  });

  test('its ListenerPolicy is valid against the pinned ListenerPolicy CRD schema', () => {
    const feature = new RoutingMtlsSingleTenantFeature('routing-mtls-single-tenant', {
      namespace: 'tour',
      instanceName: 'mtls-demo',
      hostname: 'mtls.tour',
      backendName: 'backend',
    });
    expect(validateAgainstCrd(feature.buildListenerPolicy())).toEqual([]);
  });
});

describe('RoutingMtlsSingleTenantFeature.cleanup', () => {
  test('deletes consumers before what they reference: route, policy, then the cert chain leaf to root', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    try {
      const feature = new RoutingMtlsSingleTenantFeature('routing-mtls-single-tenant', {
        namespace: 'tour',
        instanceName: 'mtls-demo',
        hostname: 'mtls.tour.kgw-poc.test',
        backendName: 'backend',
      });
      await feature.cleanup();

      // The dedicated Gateway itself and its gateway-shim Certificate/Secret are skipped by
      // default (force: false) - deleting the Gateway means a recreate gets a new LoadBalancer
      // IP, and a real ACME issuer is slow/rate-limited to re-issue. The mTLS CA chain below is
      // self-signed, so it's always removed regardless of force.
      expect(deleted.map(args => `${args[1]}/${args[2]}`)).toEqual([
        'HTTPRoute/mtls-demo',
        'ListenerPolicy/mtls-demo-listener-policy',
        'Certificate/mtls-demo-client-cert',
        'Secret/mtls-demo-client',
        'Issuer/mtls-demo-client-issuer',
        'Certificate/mtls-demo-ca-cert',
        'Secret/mtls-demo-ca',
        'Issuer/mtls-demo-ca-issuer',
      ]);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test("force: true also deletes the dedicated Gateway's own Certificate/Secret", async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    try {
      const feature = new RoutingMtlsSingleTenantFeature('routing-mtls-single-tenant', {
        namespace: 'tour',
        instanceName: 'mtls-demo',
        hostname: 'mtls.tour.kgw-poc.test',
        backendName: 'backend',
        force: true,
      });
      await feature.cleanup();

      expect(deleted.map(args => `${args[1]}/${args[2]}`)).toEqual([
        'HTTPRoute/mtls-demo',
        'ListenerPolicy/mtls-demo-listener-policy',
        'Gateway/mtls-demo-gateway',
        'Certificate/mtls-demo-gateway-tls',
        'Secret/mtls-demo-gateway-tls',
        'Certificate/mtls-demo-client-cert',
        'Secret/mtls-demo-client',
        'Issuer/mtls-demo-client-issuer',
        'Certificate/mtls-demo-ca-cert',
        'Secret/mtls-demo-ca',
        'Issuer/mtls-demo-ca-issuer',
      ]);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('never deletes the CA Secret before a resource that still references it', async () => {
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
        instanceName: 'mtls-demo',
        hostname: 'mtls.tour',
        backendName: 'backend',
      };
      const docs = (
        await FeatureManager.deploy('routing-mtls-single-tenant', config, { dryRun: true })
      ).map(d => yaml.load(d));
      await new RoutingMtlsSingleTenantFeature('routing-mtls-single-tenant', config).cleanup();

      const caSecretAt = deleted.indexOf('Secret/mtls-demo-ca');
      const referencing = docs.filter(doc => JSON.stringify(doc.spec).includes('"mtls-demo-ca"'));
      expect(referencing.map(doc => doc.kind).sort()).toEqual([
        'Certificate',
        'Issuer',
        'ListenerPolicy',
      ]);
      for (const doc of referencing) {
        expect(deleted.indexOf(`${doc.kind}/${doc.metadata.name}`)).toBeLessThan(caSecretAt);
      }
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});

describe('RoutingMtlsSingleTenantFeature.validate', () => {
  test('throws when backendName is missing', () => {
    const feature = new RoutingMtlsSingleTenantFeature('routing-mtls-single-tenant', {
      namespace: 'tour',
      hostname: 'mtls.tour.kgw-poc.test',
    });
    expect(() => feature.validate()).toThrow();
  });

  test('throws when hostname is missing', () => {
    const feature = new RoutingMtlsSingleTenantFeature('routing-mtls-single-tenant', {
      namespace: 'tour',
      backendName: 'backend',
    });
    expect(() => feature.validate()).toThrow();
  });
});
