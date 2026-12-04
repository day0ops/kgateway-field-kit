import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { WorkshopBackendFeature } from '../../features/workshop-backend/index.js';

let originalFeatures;

beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.gatewayRef = null;
  FeatureManager.register('workshop-backend', WorkshopBackendFeature);
});

afterEach(() => {
  FeatureManager.features = originalFeatures;
  FeatureManager.gatewayRef = null;
});

describe('WorkshopBackendFeature.deploy (dry run)', () => {
  test('deploys go-httpbin on the configured namespace/instance name', async () => {
    const docs = await FeatureManager.deploy(
      'workshop-backend',
      { namespace: 'tour', instanceName: 'backend' },
      { dryRun: true },
    );

    expect(docs.length).toBe(2);
    expect(docs[0]).toContain('kind: Deployment');
    expect(docs[0]).toContain('name: backend');
    expect(docs[0]).toContain('namespace: tour');
    expect(docs[0]).toContain('image: mccutchen/go-httpbin:2.26.0');
    expect(docs[0]).toContain('containerPort: 8080');
    expect(docs[1]).toContain('kind: Service');
    expect(docs[1]).toContain('name: backend');
    expect(docs[1]).toContain('port: 8080');
  });

  test("liveness/readiness probes target go-httpbin's own /status/200 endpoint", async () => {
    const docs = await FeatureManager.deploy(
      'workshop-backend',
      { namespace: 'tour', instanceName: 'backend' },
      { dryRun: true },
    );

    expect(docs[0]).toContain('/status/200');
    expect(docs[0]).not.toContain('/healthz');
  });

  test("when hostname is set, builds a dedicated Gateway and an access-log ListenerPolicy targeting it, and points FeatureManager's ref at it", async () => {
    const docs = await FeatureManager.deploy(
      'workshop-backend',
      { namespace: 'tour', instanceName: 'backend', hostname: 'tour.kgw-poc.test' },
      { dryRun: true },
    );

    expect(docs.length).toBe(4);

    expect(docs[2]).toContain('kind: Gateway');
    expect(docs[2]).toContain('name: backend-gateway');
    expect(docs[2]).toContain('cert-manager.io/cluster-issuer: selfsigned-issuer');
    expect(docs[2]).toContain('hostname: tour.kgw-poc.test');
    expect(docs[2]).not.toContain('protocol: HTTP\n');

    expect(docs[3]).toContain('kind: ListenerPolicy');
    expect(docs[3]).toContain('name: backend-gateway-access-log');
    expect(docs[3]).toContain('name: backend-gateway'); // targetRefs point at the Gateway
    expect(docs[3]).toContain('accessLog');

    expect(FeatureManager.getGatewayRef()).toEqual({ name: 'backend-gateway', namespace: 'tour' });
  });

  test('does not build a Gateway or ListenerPolicy when hostname is unset', async () => {
    const docs = await FeatureManager.deploy(
      'workshop-backend',
      { namespace: 'tour', instanceName: 'backend' },
      { dryRun: true },
    );

    expect(docs.length).toBe(2);
    expect(FeatureManager.getGatewayRef()).toEqual({
      name: 'kgw-gateway',
      namespace: FeatureManager.getDefaultNamespace(),
    });
  });
});

describe('WorkshopBackendFeature.deploy (live, with hostname)', () => {
  test("installs a dedicated Gateway, applies the access-log ListenerPolicy, and points FeatureManager's ref at it", async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalApplyYaml = KubernetesHelper.applyYaml;
    const originalKubectl = KubernetesHelper.kubectl;
    const applied = [];
    KubernetesHelper.applyYaml = async yamlContent => applied.push(yamlContent);
    KubernetesHelper.kubectl = async () => ({ stdout: 'Active', exitCode: 0 });

    try {
      const feature = new WorkshopBackendFeature('workshop-backend', {
        namespace: 'tour',
        instanceName: 'backend',
        hostname: 'tour.kgw-poc.test',
      });
      await feature.deploy();

      expect(applied).toHaveLength(4);
      expect(applied[2]).toContain('kind: Gateway');
      expect(applied[3]).toContain('kind: ListenerPolicy');
      expect(FeatureManager.getGatewayRef()).toEqual({
        name: 'backend-gateway',
        namespace: 'tour',
      });
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});

describe('WorkshopBackendFeature.cleanup', () => {
  test('deletes the Deployment, Service, and ListenerPolicy when hostname is set, but skips the dedicated Gateway by default', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    try {
      const feature = new WorkshopBackendFeature('workshop-backend', {
        namespace: 'tour',
        instanceName: 'backend',
        hostname: 'tour.kgw-poc.test',
      });
      await feature.cleanup();

      expect(deleted.some(args => args.includes('Deployment') && args.includes('backend'))).toBe(
        true,
      );
      expect(deleted.some(args => args.includes('Service') && args.includes('backend'))).toBe(true);
      // Deleting the Gateway means a recreate gets a new LoadBalancer IP (re-triggering
      // external-dns and its DNS propagation delay), so it's skipped by default like its cert.
      expect(
        deleted.some(args => args.includes('Gateway') && args.includes('backend-gateway')),
      ).toBe(false);
      expect(
        deleted.some(
          args => args.includes('ListenerPolicy') && args.includes('backend-gateway-access-log'),
        ),
      ).toBe(true);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('force: true also deletes the dedicated Gateway when hostname is set', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    try {
      const feature = new WorkshopBackendFeature('workshop-backend', {
        namespace: 'tour',
        instanceName: 'backend',
        hostname: 'tour.kgw-poc.test',
        force: true,
      });
      await feature.cleanup();

      expect(
        deleted.some(args => args.includes('Gateway') && args.includes('backend-gateway')),
      ).toBe(true);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('does not touch any Gateway or ListenerPolicy when hostname is unset', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    try {
      const feature = new WorkshopBackendFeature('workshop-backend', {
        namespace: 'tour',
        instanceName: 'backend',
      });
      await feature.cleanup();

      expect(deleted.some(args => args.includes('Gateway'))).toBe(false);
      expect(deleted.some(args => args.includes('ListenerPolicy'))).toBe(false);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});
