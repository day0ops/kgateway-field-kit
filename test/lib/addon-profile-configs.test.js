// test/lib/addon-profile-configs.test.js
import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { EnvironmentManager } from '../../src/lib/environment.js';
import { ProfileManager } from '../../src/lib/profiles.js';
import { InfraStateManager } from '../../src/lib/infra-state.js';

describe('config/environments/local.yaml', () => {
  test('loads and exposes the optional cloudflare dns block and addon version pins', async () => {
    const env = await EnvironmentManager.load('local');
    expect(env.spec.dns.provider).toBe('cloudflare');
    expect(env.spec.addons['cert-manager'].version).toBe('1.21.3');
  });
});

describe('config/environments/aws-dev.yaml', () => {
  test('loads and exposes the gitops block, aws region, and full addon version-pin map', async () => {
    const env = await EnvironmentManager.load('aws-dev');
    expect(env.spec.gitops.repoURL).toBe('https://github.com/day0ops/kgateway-field-kit');
    expect(env.spec.gitops.basePath).toBe('usecases');
    expect(env.spec.aws.region).toBe('ap-southeast-2');
    expect(env.spec.addons['aws-load-balancer-controller'].version).toBe('3.6.2');
    expect(env.spec.addons.telemetry['kube-prom-stack'].version).toBe('93.1.1');
  });
});

describe('config/profiles/local-single-cluster.yaml', () => {
  test('resolves the full addon stack, with DNS-01 cert-manager via cloudflare', async () => {
    const profile = await ProfileManager.load(
      join(process.cwd(), 'config/profiles/local-single-cluster.yaml'),
    );
    expect(profile.addons.map(a => a.name)).toEqual([
      'cert-manager',
      'external-dns',
      'keycloak',
      'telemetry',
      'argocd',
      'dev-portal',
    ]);
    const certManager = profile.addons.find(a => a.name === 'cert-manager');
    expect(certManager.config.letsencrypt.enabled).toBe(true);
    expect(certManager.config.letsencrypt.provider).toBe('cloudflare');

    const externalDns = profile.addons.find(a => a.name === 'external-dns');
    expect(externalDns.config.provider).toBe('cloudflare');
    expect(externalDns.config.domainFilter).toBe('day0ops.com');

    const argocd = profile.addons.find(a => a.name === 'argocd');
    expect(argocd.config.gitops.repoURL).toBe('https://github.com/day0ops/kgateway-field-kit');
    expect(argocd.config.hostname).toBe('argocd.kgw.lab.day0ops.com');
  });
});

describe('config/profiles/eks-enterprise-kgateway-complete.yaml', () => {
  // The profile's aws-load-balancer-controller addon resolves {{infra.clusters.demo.iam.albControllerRoleArn}},
  // which reads real provisioned infra state (there is none in a test run) - fake it the same way
  // Task 13 (infra-manager.test.js) does, via a temp KGW_FK_OUTPUT_BASE.
  let tmpRoot;

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'kgw-addon-profile-test-'));
    process.env.KGW_FK_OUTPUT_BASE = join(tmpRoot, '._output', 'infra');
    await InfraStateManager.setProvisioning('eks-single-cluster', 'eks', [{ name: 'demo' }]);
    await InfraStateManager.setProvisioned('eks-single-cluster', 'eks', [
      {
        name: 'demo',
        context: 'demo-ctx',
        cluster: 'demo-cluster',
        iam: { albControllerRoleArn: 'arn:aws:iam::123456789012:role/alb-controller' },
      },
    ]);
  });

  afterEach(() => {
    delete process.env.KGW_FK_OUTPUT_BASE;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('resolves all 7 addons with templates filled in', async () => {
    const profile = await ProfileManager.load(
      join(process.cwd(), 'config/profiles/eks-enterprise-kgateway-complete.yaml'),
    );
    const names = profile.addons.map(a => a.name);
    expect(names).toEqual([
      'cert-manager',
      'external-dns',
      'aws-load-balancer-controller',
      'keycloak',
      'telemetry',
      'argocd',
      'dev-portal',
    ]);

    const certManager = profile.addons.find(a => a.name === 'cert-manager');
    expect(certManager.config.letsencrypt.email).toBe('demo@solo.io');
    expect(certManager.config.letsencrypt.region).toBe('ap-southeast-2');

    const albController = profile.addons.find(a => a.name === 'aws-load-balancer-controller');
    expect(albController.config.clusterName).toBe('demo-cluster');

    const argocd = profile.addons.find(a => a.name === 'argocd');
    expect(argocd.config.gitops.repoURL).toBe('https://github.com/day0ops/kgateway-field-kit');
  });
});
