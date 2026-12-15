import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProfileManager } from '../../src/lib/profiles.js';
import { EnvironmentManager } from '../../src/lib/environment.js';
import { InfraStateManager } from '../../src/lib/infra-state.js';

describe('config/environments/*.yaml', () => {
  test('local environment loads and validates', async () => {
    const env = await EnvironmentManager.load('local');
    expect(env.spec.domains.core.kgateway).toBe('kgw.kgw.lab.day0ops.com');
  });

  test('aws-dev environment loads and validates, with route53 DNS', async () => {
    const env = await EnvironmentManager.load('aws-dev');
    expect(env.spec.dns.provider).toBe('route53');
    expect(env.spec.domains.core.kgateway).toBe('kgw.aws-dev.example.com');
  });
});

describe('config/profiles/local-single-cluster.yaml', () => {
  test('loads with no infra binding and resolves its environment-templated hostname', async () => {
    const profile = await ProfileManager.load(
      `${process.cwd()}/config/profiles/local-single-cluster.yaml`,
    );
    expect(profile.infra).toBe(null);
    expect(profile.gateway.hostname).toBe('kgw.kgw.lab.day0ops.com');
    expect(profile.kgateway.chart).toBe('enterprise-kgateway');
  });
});

describe('config/profiles/enterprise-capabilities-tour.yaml', () => {
  test('loads with no infra binding and resolves its environment-templated hostname', async () => {
    const profile = await ProfileManager.load(
      `${process.cwd()}/config/profiles/enterprise-capabilities-tour.yaml`,
    );
    expect(profile.infra).toBe(null);
    expect(profile.gateway.hostname).toBe('kgw.kgw.lab.day0ops.com');
    expect(profile.kgateway.chart).toBe('enterprise-kgateway');
  });
});

describe('config/profiles/eks-enterprise-kgateway-complete.yaml', () => {
  // The profile's aws-load-balancer-controller addon resolves {{infra.clusters.demo.*}}
  // templates, which need real provisioned infra state (there is none in a test run).
  let tmpRoot;

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'kgw-profile-configs-test-'));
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

  test('binds to the eks-single-cluster infra profile and resolves its templated fields', async () => {
    const env = await EnvironmentManager.load('aws-dev');
    const profile = await ProfileManager.load(
      `${process.cwd()}/config/profiles/eks-enterprise-kgateway-complete.yaml`,
    );
    expect(profile.infra).toBe('eks-single-cluster');
    expect(profile.gateway.hostname).toBe('kgw.aws-dev.example.com');
    expect(profile.gateway.sourceRanges).toEqual([env.spec.security.vpnSourceRanges]);
  });
});
