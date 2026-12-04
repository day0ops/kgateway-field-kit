import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { RoutingTlsSniFeature } from '../../features/routing-tls-sni/index.js';
import yaml from 'js-yaml';

let originalFeatures;

beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.gatewayRef = null;
  FeatureManager.register('routing-tls-sni', RoutingTlsSniFeature);
});

afterEach(() => {
  FeatureManager.features = originalFeatures;
  FeatureManager.gatewayRef = null;
});

describe('RoutingTlsSniFeature.deploy (dry run)', () => {
  test('single hostname builds one HTTPS listener and one HTTPRoute', async () => {
    const docs = await FeatureManager.deploy(
      'routing-tls-sni',
      {
        namespace: 'tour',
        instanceName: 'tls-demo',
        hostname: 'tls.tour.kgw-poc.test',
        backendName: 'backend',
      },
      { dryRun: true },
    );

    expect(docs.length).toBe(2);

    expect(docs[0]).toContain('kind: Gateway');
    expect(docs[0]).toContain('name: tls-demo-gateway');
    expect(docs[0]).toContain('cert-manager.io/cluster-issuer: selfsigned-issuer');
    expect(docs[0]).toContain('hostname: tls.tour.kgw-poc.test');
    expect((docs[0].match(/protocol: HTTPS/g) || []).length).toBe(1);
    expect(docs[0]).not.toContain('protocol: HTTP\n');
    expect(docs[0]).toContain('name: tls-demo-gateway-tls');

    expect(docs[1]).toContain('kind: HTTPRoute');
    expect(docs[1]).toContain('tls.tour.kgw-poc.test');
    expect(docs[1]).toContain('name: backend');
    expect(docs[1]).toContain('sectionName: https');

    expect(FeatureManager.gatewayRef).toBeNull();
  });

  test('multiple hostnames build distinct per-host certs and routes, for real SNI selection', async () => {
    const docs = await FeatureManager.deploy(
      'routing-tls-sni',
      {
        namespace: 'tour',
        instanceName: 'sni-demo',
        hostnames: ['a.tour.kgw-poc.test', 'b.tour.kgw-poc.test'],
        backendName: 'backend',
      },
      { dryRun: true },
    );

    expect(docs.length).toBe(3);

    expect(docs[0]).toContain('kind: Gateway');
    expect((docs[0].match(/protocol: HTTPS/g) || []).length).toBe(2);
    expect(docs[0]).toContain('name: sni-demo-gateway-0-tls');
    expect(docs[0]).toContain('name: sni-demo-gateway-1-tls');
    expect(docs[0]).toContain('hostname: a.tour.kgw-poc.test');
    expect(docs[0]).toContain('hostname: b.tour.kgw-poc.test');

    expect(docs[1]).toContain('kind: HTTPRoute');
    expect(docs[1]).toContain('a.tour.kgw-poc.test');
    expect(docs[1]).toContain('sectionName: https-0');

    expect(docs[2]).toContain('kind: HTTPRoute');
    expect(docs[2]).toContain('b.tour.kgw-poc.test');
    expect(docs[2]).toContain('sectionName: https-1');

    expect(FeatureManager.gatewayRef).toBeNull();
  });

  test('every route attaches to the Gateway listener serving its own hostname', async () => {
    const hostnames = ['a.tour', 'b.tour', 'c.tour'];
    const docs = await FeatureManager.deploy(
      'routing-tls-sni',
      { namespace: 'tour', instanceName: 'sni', hostnames, backendName: 'backend' },
      { dryRun: true },
    );
    const [gateway, ...routes] = docs.map(doc => yaml.load(doc));
    const listenerHost = Object.fromEntries(gateway.spec.listeners.map(l => [l.name, l.hostname]));

    expect(routes).toHaveLength(3);
    for (const route of routes) {
      expect(listenerHost[route.spec.parentRefs[0].sectionName]).toBe(route.spec.hostnames[0]);
    }
  });
});

describe('RoutingTlsSniFeature.cleanup', () => {
  test('deletes every HTTPRoute for multi-hostname, but skips the Gateway by default', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    try {
      const feature = new RoutingTlsSniFeature('routing-tls-sni', {
        namespace: 'tour',
        instanceName: 'sni-demo',
        hostnames: ['a.tour.kgw-poc.test', 'b.tour.kgw-poc.test'],
        backendName: 'backend',
      });
      await feature.cleanup();

      expect(deleted.some(args => args.includes('HTTPRoute') && args.includes('sni-demo-0'))).toBe(
        true,
      );
      expect(deleted.some(args => args.includes('HTTPRoute') && args.includes('sni-demo-1'))).toBe(
        true,
      );
      // Deleting the Gateway means a recreate gets a new LoadBalancer IP (re-triggering
      // external-dns and its DNS propagation delay), so it's skipped by default like its cert.
      expect(
        deleted.some(args => args.includes('Gateway') && args.includes('sni-demo-gateway')),
      ).toBe(false);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('deletes single HTTPRoute for single-hostname, but skips the Gateway by default', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    try {
      const feature = new RoutingTlsSniFeature('routing-tls-sni', {
        namespace: 'tour',
        instanceName: 'tls-demo',
        hostname: 'tls.tour.kgw-poc.test',
        backendName: 'backend',
      });
      await feature.cleanup();

      expect(deleted.some(args => args.includes('HTTPRoute') && args.includes('tls-demo'))).toBe(
        true,
      );
      expect(
        deleted.some(args => args.includes('Gateway') && args.includes('tls-demo-gateway')),
      ).toBe(false);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('force: true also deletes the Gateway', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    try {
      const feature = new RoutingTlsSniFeature('routing-tls-sni', {
        namespace: 'tour',
        instanceName: 'tls-demo',
        hostname: 'tls.tour.kgw-poc.test',
        backendName: 'backend',
        force: true,
      });
      await feature.cleanup();

      expect(
        deleted.some(args => args.includes('Gateway') && args.includes('tls-demo-gateway')),
      ).toBe(true);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});

describe('RoutingTlsSniFeature.validate', () => {
  test('throws when backendName is missing', () => {
    const feature = new RoutingTlsSniFeature('routing-tls-sni', {
      namespace: 'tour',
      hostname: 'tls.tour.kgw-poc.test',
    });
    expect(() => feature.validate()).toThrow();
  });

  test('throws when neither hostname nor hostnames is set', () => {
    const feature = new RoutingTlsSniFeature('routing-tls-sni', {
      namespace: 'tour',
      backendName: 'backend',
    });
    expect(() => feature.validate()).toThrow();
  });
});
