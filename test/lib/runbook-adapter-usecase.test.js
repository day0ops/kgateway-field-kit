import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { UseCaseManager } from '../../src/lib/usecases.js';
import { WalkthroughManager } from '../../src/lib/walkthroughs.js';
import { EnvironmentManager } from '../../src/lib/environment.js';
import { UseCaseAdapter } from '../../src/lib/runbook-adapters/usecase.js';
import { SkygateFeature } from '../../features/skygate/index.js';

const SKYGATE_NOTE =
  "skygate is Solo's demo flight-ops app; ask your SE for image access or substitute your own backend.";

class FakeFeature extends Feature {
  async deploy() {
    await this.applyResource({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: this.config.instanceName || 'fake' },
    });
  }

  async cleanup() {}
}

let originalFeatures;
beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.register('fake-feature', FakeFeature);
});
afterEach(() => {
  FeatureManager.features = originalFeatures;
});

function writeUseCase(root, yamlBody) {
  const dir = join(root, 'config', 'usecases');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'demo.yaml'), yamlBody);
}

describe('UseCaseAdapter.generate', () => {
  let origUseCasesDir, origWalkthroughsDir, origEnvDir;
  beforeEach(() => {
    origUseCasesDir = UseCaseManager.USECASES_DIR;
    origWalkthroughsDir = WalkthroughManager.WALKTHROUGHS_DIR;
    origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
  });
  afterEach(() => {
    UseCaseManager.USECASES_DIR = origUseCasesDir;
    WalkthroughManager.WALKTHROUGHS_DIR = origWalkthroughsDir;
    EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
  });

  test('renders every feature via dry-run, regardless of spec.gitops', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecase-adapter-'));
    writeUseCase(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        '  description: A demo use case',
        'spec:',
        '  gitops: true',
        '  features:',
        '    - { name: fake-feature, instanceName: one }',
        '',
      ].join('\n'),
    );
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');

    const md = await UseCaseAdapter.generate('demo', 1, root);
    expect(md).toContain('## Lab 1: Demo');
    expect(md).toContain('kind: ConfigMap');
  });

  test("creates the lab's namespace before rendering any feature", async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecase-adapter-ns-'));
    writeUseCase(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  features:',
        '    - { name: fake-feature, instanceName: one }',
        '',
      ].join('\n'),
    );
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');

    const md = await UseCaseAdapter.generate('demo', 1, root);
    const createNs = 'kubectl create namespace demo --dry-run=client -o yaml | kubectl apply -f -';
    expect(md).toContain('```bash\n' + createNs + '\n```');
    expect(md.indexOf(createNs)).toBeLessThan(md.indexOf('kind: ConfigMap'));
  });

  test('also creates a namespace a feature overrides via its own config.namespace', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecase-adapter-ns-override-'));
    writeUseCase(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  features:',
        '    - { name: fake-feature, instanceName: one }',
        '    - { name: fake-feature, instanceName: two, config: { namespace: elsewhere } }',
        '',
      ].join('\n'),
    );
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');

    const md = await UseCaseAdapter.generate('demo', 1, root);
    expect(md).toContain('kubectl create namespace demo --dry-run=client');
    expect(md).toContain('kubectl create namespace elsewhere --dry-run=client');
  });

  test("notes skygate's private image after the features of a use case deploying skygate", async () => {
    FeatureManager.register('skygate', SkygateFeature);
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecase-adapter-skygate-'));
    writeUseCase(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  features:',
        '    - { name: skygate, instanceName: skygate-v1 }',
        '    - { name: fake-feature, instanceName: one }',
        '',
      ].join('\n'),
    );
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');

    const md = await UseCaseAdapter.generate('demo', 1, root);
    expect(md).toContain(SKYGATE_NOTE);
    expect(md.indexOf(SKYGATE_NOTE)).toBeGreaterThan(md.indexOf('kind: ConfigMap'));
  });

  test('omits the skygate note for a use case that does not deploy skygate', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecase-adapter-noskygate-'));
    writeUseCase(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  features:',
        '    - { name: fake-feature, instanceName: one }',
        '',
      ].join('\n'),
    );
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');

    expect(await UseCaseAdapter.generate('demo', 1, root)).not.toContain(SKYGATE_NOTE);
  });

  test('a direct feature with a sidecar renders its fallback text, not a Kubernetes resource', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecase-adapter-direct-'));
    const sidecarDir = join(root, 'features', 'auth-jwt-realm');
    mkdirSync(sidecarDir, { recursive: true });
    writeFileSync(
      join(sidecarDir, 'runbook.js'),
      'export function generate(cfg) { return `Bootstraps Keycloak realm ${cfg.realm} via the Admin API.`; }\n',
    );
    writeUseCase(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  features:',
        '    - { name: auth-jwt-realm, direct: true, config: { realm: kgateway-demo, clientId: skygate } }',
        '    - { name: fake-feature, instanceName: one }',
        '',
      ].join('\n'),
    );
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');

    const md = await UseCaseAdapter.generate('demo', 1, root);
    expect(md).toContain('kgateway-demo');
    expect(md).toContain('Admin API');
  });

  test('renders a mermaid block when spec.diagram is set', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecase-adapter-diagram-'));
    writeUseCase(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  diagram: |',
        '    sequenceDiagram',
        '      Client->>Gateway: GET /v1/flights',
        '  features:',
        '    - { name: fake-feature, instanceName: one }',
        '',
      ].join('\n'),
    );
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');

    const md = await UseCaseAdapter.generate('demo', 1, root);
    expect(md).toContain('```mermaid');
    expect(md).toContain('sequenceDiagram');
  });

  test('renders no "Test It" section when spec.testWith is unset', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecase-adapter-notest-'));
    writeUseCase(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  features:',
        '    - { name: fake-feature, instanceName: one }',
        '',
      ].join('\n'),
    );
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');

    const md = await UseCaseAdapter.generate('demo', 1, root);
    expect(md).not.toContain('Test It');
  });

  test('renders a "Test It" section from the linked walkthrough when spec.testWith is set', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecase-adapter-testwith-'));
    writeUseCase(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  testWith: demo-walkthrough',
        '  features:',
        '    - { name: fake-feature, instanceName: one }',
        '',
      ].join('\n'),
    );
    const wtDir = join(root, 'config', 'walkthroughs');
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(
      join(wtDir, 'demo-walkthrough.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo-walkthrough',
        'spec:',
        '  screens:',
        '    - name: s1',
        '      title: Verify It',
        '      narration: x',
        '      steps:',
        '        - kind: http',
        '          label: Check',
        '          url: https://example.test/',
        '',
      ].join('\n'),
    );
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
    WalkthroughManager.WALKTHROUGHS_DIR = wtDir;

    const md = await UseCaseAdapter.generate('demo', 1, root);
    expect(md).toContain('Test It');
    expect(md).toContain('Verify It');
  });

  test('a use case using {{env.*}} templates against its own spec.environment is genericized, never leaking the real domain', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-usecase-adapter-genericize-'));
    const envDir = join(root, 'config', 'environments');
    mkdirSync(envDir, { recursive: true });
    writeFileSync(
      join(envDir, 'local.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Environment',
        'metadata:',
        '  name: local',
        'spec:',
        '  domains: { app: { skygate: skygate.example.com } }',
        '',
      ].join('\n'),
    );
    const sidecarDir = join(root, 'features', 'auth-jwt-realm');
    mkdirSync(sidecarDir, { recursive: true });
    writeFileSync(
      join(sidecarDir, 'runbook.js'),
      'export function generate(cfg) { return `Redirect URI: ${cfg.redirectUri}`; }\n',
    );
    writeUseCase(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  environment: local',
        '  features:',
        "    - { name: auth-jwt-realm, direct: true, config: { redirectUri: 'https://{{env.domains.app.skygate}}/callback' } }",
        '',
      ].join('\n'),
    );
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
    EnvironmentManager.ENVIRONMENTS_DIR = envDir;

    const md = await UseCaseAdapter.generate('demo', 1, root);
    expect(md).toContain('${DOMAINS_APP_SKYGATE}');
    expect(md).not.toContain('skygate.example.com');
  });
});
