import { test, expect, describe } from 'bun:test';
import { SkygateFeature } from '../../features/skygate/index.js';
import { FeatureManager } from '../../src/lib/feature.js';

describe('SkygateFeature defaults', () => {
  test('defaults to v1/blue, the pinned ports, and the dev image tag', () => {
    const feature = new SkygateFeature('skygate', {});
    expect(feature.version).toBe('v1');
    expect(feature.color).toBe('blue');
    expect(feature.httpPort).toBe(8080);
    expect(feature.grpcPort).toBe(9090);
    expect(feature.image).toBe('skygate:dev');
    expect(feature.resourceName).toBe('skygate');
  });

  test('config overrides defaults, including instanceName for the resource name', () => {
    const feature = new SkygateFeature('skygate', {
      instanceName: 'skygate-v2',
      version: 'v2',
      color: 'green',
      image: 'skygate:v2.0.0',
    });
    expect(feature.version).toBe('v2');
    expect(feature.color).toBe('green');
    expect(feature.image).toBe('skygate:v2.0.0');
    expect(feature.resourceName).toBe('skygate-v2');
  });
});

describe('SkygateFeature.buildDeployment / buildService', () => {
  test('buildDeployment sets the resource name, image, ports, and version/color env vars', () => {
    const feature = new SkygateFeature('skygate', {
      instanceName: 'skygate-v2',
      version: 'v2',
      color: 'green',
    });
    const deployment = feature.buildDeployment();
    expect(deployment.kind).toBe('Deployment');
    expect(deployment.metadata.name).toBe('skygate-v2');
    const container = deployment.spec.template.spec.containers[0];
    expect(container.image).toBe('skygate:dev');
    expect(container.imagePullPolicy).toBe('Always');
    expect(container.env).toContainEqual({ name: 'VERSION', value: 'v2' });
    expect(container.env).toContainEqual({ name: 'COLOR', value: 'green' });
    expect(container.env).toContainEqual({ name: 'PORT', value: '8080' });
    expect(container.env).toContainEqual({ name: 'GRPC_PORT', value: '9090' });
  });

  test('buildService exposes both http and grpc named ports', () => {
    const feature = new SkygateFeature('skygate', { instanceName: 'skygate-v1' });
    const service = feature.buildService();
    expect(service.kind).toBe('Service');
    expect(service.metadata.name).toBe('skygate-v1');
    expect(service.spec.ports).toEqual([
      { name: 'http', port: 8080, targetPort: 'http' },
      { name: 'grpc', port: 9090, targetPort: 'grpc' },
    ]);
  });
});

describe('SkygateFeature.deploy (dry run)', () => {
  test('renders exactly one Deployment and one Service document', async () => {
    const feature = new SkygateFeature('skygate', { instanceName: 'skygate-v1', dryRun: true });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(2);
    expect(feature._dryRunYaml[0]).toContain('kind: Deployment');
    expect(feature._dryRunYaml[1]).toContain('kind: Service');
  });

  test('also renders a dedicated Gateway when hostname is set', async () => {
    const feature = new SkygateFeature('skygate', {
      instanceName: 'skygate-walkthrough',
      hostname: 'demo.example.com',
      dryRun: true,
    });
    await feature.deploy();

    expect(feature._dryRunYaml.length).toBe(3);
    expect(feature._dryRunYaml[2]).toContain('kind: Gateway');
    expect(feature._dryRunYaml[2]).toContain('name: skygate-walkthrough-gateway');
    expect(feature._dryRunYaml[2]).toContain('hostname: demo.example.com');
  });

  test("points FeatureManager's gateway ref at its dedicated Gateway, same as a live deploy", async () => {
    const feature = new SkygateFeature('skygate', {
      instanceName: 'skygate-walkthrough',
      hostname: 'demo.example.com',
      dryRun: true,
    });
    try {
      await feature.deploy();
      expect(FeatureManager.getGatewayRef()).toEqual({
        name: 'skygate-walkthrough-gateway',
        namespace: feature.namespace,
      });
    } finally {
      FeatureManager.gatewayRef = null;
    }
  });
});

describe('SkygateFeature.deploy (live, with hostname)', () => {
  test("installs a dedicated Gateway and points FeatureManager's gateway ref at it", async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalApplyYaml = KubernetesHelper.applyYaml;
    const originalKubectl = KubernetesHelper.kubectl;
    const applied = [];
    KubernetesHelper.applyYaml = async yamlContent => applied.push(yamlContent);
    KubernetesHelper.kubectl = async () => ({ stdout: 'Active', exitCode: 0 });

    try {
      const feature = new SkygateFeature('skygate', {
        instanceName: 'skygate-walkthrough',
        hostname: 'demo.example.com',
      });
      await feature.deploy();

      expect(applied).toHaveLength(3);
      expect(applied[2]).toContain('kind: Gateway');
      expect(FeatureManager.getGatewayRef()).toEqual({
        name: 'skygate-walkthrough-gateway',
        namespace: feature.namespace,
      });
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
      KubernetesHelper.kubectl = originalKubectl;
      FeatureManager.gatewayRef = null;
    }
  });
});

describe('SkygateFeature.cleanup', () => {
  // Deleting the dedicated Gateway means a recreate gets a new LoadBalancer IP (re-triggering
  // external-dns and its DNS propagation delay), so it's skipped by default like its cert.
  test('skips the dedicated Gateway by default when hostname is set', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    try {
      const feature = new SkygateFeature('skygate', {
        instanceName: 'skygate-walkthrough',
        hostname: 'demo.example.com',
      });
      await feature.cleanup();

      expect(deleted.find(args => args.includes('Gateway'))).toBeUndefined();
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('force: true deletes the dedicated Gateway when hostname is set', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    try {
      const feature = new SkygateFeature('skygate', {
        instanceName: 'skygate-walkthrough',
        hostname: 'demo.example.com',
        force: true,
      });
      await feature.cleanup();

      const gatewayDelete = deleted.find(args => args.includes('Gateway'));
      expect(gatewayDelete).toContain('skygate-walkthrough-gateway');
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('does not touch any Gateway when hostname is unset', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const deleted = [];
    KubernetesHelper.kubectl = async args => {
      deleted.push(args);
      return { stdout: '', exitCode: 0 };
    };

    try {
      const feature = new SkygateFeature('skygate', { instanceName: 'skygate-v1' });
      await feature.cleanup();

      expect(deleted.some(args => args.includes('gateway'))).toBe(false);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});
