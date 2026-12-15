import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { KeycloakFeature } from '../../addons/keycloak/index.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';
import { KubernetesHelper } from '../../src/lib/common.js';

const REQUIRED_VARS = [
  'KEYCLOAK_ADMIN_USERNAME',
  'KEYCLOAK_ADMIN_PASSWORD',
  'KEYCLOAK_POSTGRES_USER',
  'KEYCLOAK_POSTGRES_PASSWORD',
];

describe('KeycloakFeature.validate', () => {
  let origValues;

  beforeEach(() => {
    origValues = Object.fromEntries(REQUIRED_VARS.map(v => [v, process.env[v]]));
    REQUIRED_VARS.forEach(v => delete process.env[v]);
  });

  afterEach(() => {
    for (const v of REQUIRED_VARS) {
      if (origValues[v] === undefined) delete process.env[v];
      else process.env[v] = origValues[v];
    }
  });

  test('throws listing every missing required env var', () => {
    const feature = new KeycloakFeature('keycloak', {});
    expect(() => feature.validate()).toThrow(/KEYCLOAK_ADMIN_USERNAME/);
    expect(() => feature.validate()).toThrow(/KEYCLOAK_POSTGRES_PASSWORD/);
  });

  test('passes when all required env vars are set', () => {
    REQUIRED_VARS.forEach(v => {
      process.env[v] = 'test-value';
    });
    const feature = new KeycloakFeature('keycloak', {});
    expect(feature.validate()).toBe(true);
  });
});

describe('KeycloakFeature defaults', () => {
  test('defaults to the keycloak namespace and pinned image versions', () => {
    const feature = new KeycloakFeature('keycloak', {});
    expect(feature.namespace).toBe('keycloak');
    expect(feature.keycloakImage).toBe(
      'australia-southeast1-docker.pkg.dev/field-engineering-apac/kasunt/keycloak:26.8.2',
    );
    expect(feature.postgresVersion).toBe('18.7-alpine');
  });
});

describe('KeycloakFeature external exposure', () => {
  let originalInstall, originalApplyYaml, originalEnsureNamespace, originalWaitForDeployment;
  let calls;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_USERNAME = 'admin';
    process.env.KEYCLOAK_ADMIN_PASSWORD = 'pw';
    process.env.KEYCLOAK_POSTGRES_USER = 'pg';
    process.env.KEYCLOAK_POSTGRES_PASSWORD = 'pg-pw';
    calls = [];
    originalInstall = DedicatedGateway.install;
    originalApplyYaml = KubernetesHelper.applyYaml;
    originalEnsureNamespace = KubernetesHelper.ensureNamespace;
    originalWaitForDeployment = KubernetesHelper.waitForDeployment;
    DedicatedGateway.install = async args => {
      calls.push(['install', args]);
      return '10.0.0.5';
    };
    KubernetesHelper.applyYaml = async yamlContent => calls.push(['applyYaml', yamlContent]);
    KubernetesHelper.ensureNamespace = async () => {};
    KubernetesHelper.waitForDeployment = async () => {};
  });

  afterEach(() => {
    DedicatedGateway.install = originalInstall;
    KubernetesHelper.applyYaml = originalApplyYaml;
    KubernetesHelper.ensureNamespace = originalEnsureNamespace;
    KubernetesHelper.waitForDeployment = originalWaitForDeployment;
    delete process.env.KEYCLOAK_ADMIN_USERNAME;
    delete process.env.KEYCLOAK_ADMIN_PASSWORD;
    delete process.env.KEYCLOAK_POSTGRES_USER;
    delete process.env.KEYCLOAK_POSTGRES_PASSWORD;
  });

  test('installs a dedicated gateway and HTTPRoute when hostname is set', async () => {
    const feature = new KeycloakFeature('keycloak', { hostname: 'keycloak.example.com' });
    await feature.deploy();

    const install = calls.find(c => c[0] === 'install');
    expect(install[1]).toMatchObject({
      name: 'keycloak-gateway',
      namespace: 'keycloak',
      hostname: 'keycloak.example.com',
      label: 'Keycloak',
    });

    const routeCall = calls.find(c => c[0] === 'applyYaml' && c[1].includes('kind: HTTPRoute'));
    expect(routeCall[1]).toContain('name: keycloak-gateway');
  });

  test('skips gateway/route setup entirely when hostname is not set', async () => {
    const feature = new KeycloakFeature('keycloak', {});
    await feature.deploy();
    expect(calls.find(c => c[0] === 'install')).toBeUndefined();
  });

  test('sets KC_HOSTNAME to the fixed external https:// URL when hostname is set', async () => {
    const feature = new KeycloakFeature('keycloak', { hostname: 'keycloak.example.com' });
    await feature.deploy();

    const deploymentCall = calls.find(
      c =>
        c[0] === 'applyYaml' &&
        c[1].includes('kind: Deployment') &&
        c[1].includes('name: keycloak'),
    );
    expect(deploymentCall[1]).toContain('name: KC_HOSTNAME');
    expect(deploymentCall[1]).toContain('value: https://keycloak.example.com');
  });

  test('leaves KC_HOSTNAME blank when hostname is not set', async () => {
    const feature = new KeycloakFeature('keycloak', {});
    await feature.deploy();

    const deploymentCall = calls.find(
      c =>
        c[0] === 'applyYaml' &&
        c[1].includes('kind: Deployment') &&
        c[1].includes('name: keycloak'),
    );
    expect(deploymentCall[1]).toContain("name: KC_HOSTNAME\n              value: ''");
  });
});
