import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { ProfileManager } from '../../src/lib/profiles.js';
import { EnvironmentManager } from '../../src/lib/environment.js';
import { UseCaseManager } from '../../src/lib/usecases.js';
import { InfraStateManager } from '../../src/lib/infra-state.js';
import { RunbookBuilder, RunbookPicker, slugify } from '../../src/lib/runbook.js';
import { SkygateFeature } from '../../features/skygate/index.js';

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

/** Renders an HTTPRoute parented to whatever FeatureManager.getGatewayRef() currently says, like every real route feature. */
class FakeRouteFeature extends Feature {
  async deploy() {
    const gatewayRef = FeatureManager.getGatewayRef();
    await this.applyResource({
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: this.config.instanceName || 'fake-route', namespace: this.namespace },
      spec: { parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }] },
    });
  }

  async cleanup() {}
}

/** Renders the ambient Gateway as context, like routing-basic - so its use-case cleanup deletes whatever Gateway the ref names. */
class FakeGatewayContextFeature extends Feature {
  async deploy() {
    const { name, namespace } = FeatureManager.getGatewayRef();
    this.renderResource({
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'Gateway',
      metadata: { name, namespace },
    });
  }

  async cleanup() {}
}

let originalFeatures;
beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.register('fake-feature', FakeFeature);
  FeatureManager.register('fake-route', FakeRouteFeature);
});
afterEach(() => {
  FeatureManager.features = originalFeatures;
});

describe('RunbookBuilder.build', () => {
  let root, origProfilesDir, origEnvDir, origUseCasesDir;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kgw-runbook-builder-'));
    origProfilesDir = ProfileManager.PROFILES_DIR;
    origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
    origUseCasesDir = UseCaseManager.USECASES_DIR;

    mkdirSync(join(root, 'config', 'environments'), { recursive: true });
    writeFileSync(
      join(root, 'config', 'environments', 'local.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Environment',
        'metadata:',
        '  name: local',
        'spec:',
        '  domains: { app: { skygate: skygate.kgw.lab.day0ops.com } }',
        '',
      ].join('\n'),
    );
    mkdirSync(join(root, 'config', 'profiles'), { recursive: true });
    writeFileSync(
      join(root, 'config', 'profiles', 'demo-profile.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Profile',
        'metadata:',
        '  name: demo-profile',
        'spec:',
        '  environment: local',
        '  kgateway: { version: "2.4.0" }',
        '  gatewayApi: { version: v1.6.1 }',
        '  addons: []',
        '',
      ].join('\n'),
    );
    mkdirSync(join(root, 'config', 'usecases'), { recursive: true });
    writeFileSync(
      join(root, 'config', 'usecases', 'demo.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  environment: local',
        '  features:',
        '    - { name: fake-feature, instanceName: one, config: { hostname: "{{env.domains.app.skygate}}" } }',
        '',
      ].join('\n'),
    );

    ProfileManager.PROFILES_DIR = join(root, 'config', 'profiles');
    EnvironmentManager.ENVIRONMENTS_DIR = join(root, 'config', 'environments');
    UseCaseManager.USECASES_DIR = join(root, 'config', 'usecases');
  });

  afterEach(() => {
    ProfileManager.PROFILES_DIR = origProfilesDir;
    EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
    UseCaseManager.USECASES_DIR = origUseCasesDir;
    rmSync(root, { recursive: true, force: true });
  });

  test('build assembles prerequisites, the selected use case, and genericizes its hostname', async () => {
    const builder = new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: [],
      usecases: ['demo'],
      walkthroughs: [],
      projectRoot: root,
    });
    const md = await builder.build();
    expect(md).toContain('# Demo Runbook');
    expect(md).toContain('## Prerequisites');
    expect(md).toContain('Lab 1: Demo');
    expect(md).toContain('export DOMAINS_APP_SKYGATE="');
    expect(md).not.toContain('skygate.kgw.lab.day0ops.com');
  });

  test('opens each lab with its description and spells acronyms in the lab title', async () => {
    writeFileSync(
      join(root, 'config', 'usecases', 'auth-jwt.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: auth-jwt',
        '  description: Validate JWTs at the <b>gateway</b>, set via ${SOME_VAR}',
        'spec:',
        '  features:',
        '    - { name: fake-feature }',
        '',
      ].join('\n'),
    );
    mkdirSync(join(root, 'config', 'walkthroughs'), { recursive: true });
    writeFileSync(
      join(root, 'config', 'walkthroughs', 'portal-api-key.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: portal-api-key',
        '  description: Verify an API key gates traffic, end to end.',
        'spec:',
        '  screens:',
        '    - { name: s, title: Only Screen, narration: x, steps: [] }',
        '',
      ].join('\n'),
    );
    const md = await new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: [],
      usecases: ['auth-jwt'],
      walkthroughs: ['portal-api-key'],
      projectRoot: root,
    }).build();

    expect(md).toContain(
      '## Lab 1: Auth JWT\n\nValidate JWTs at the \\<b>gateway\\</b>, set via `${SOME_VAR}`',
    );
    expect(md).toContain(
      '## Lab 2: Portal API Key\n\nVerify an API key gates traffic, end to end.\n\n### Walkthrough\n\n#### Only Screen',
    );
    expect(md).toContain('### Lab 1: Auth JWT');
  });

  test('renders the Environment Variables section, explaining both placeholder kinds, before any install or lab command', async () => {
    const md = await new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: [],
      usecases: ['demo'],
      walkthroughs: [],
      projectRoot: root,
    }).build();

    const envVarsAt = md.indexOf('## Environment Variables');
    expect(envVarsAt).toBeGreaterThan(md.indexOf('# Demo Runbook'));
    expect(envVarsAt).toBeLessThan(md.indexOf('## Prerequisites'));
    expect(envVarsAt).toBeLessThan(md.indexOf('## Install Gateway API CRDs'));
    expect(envVarsAt).toBeLessThan(md.indexOf('## Lab 1: Demo'));
    expect(md).toContain('# Configuration values (replace the examples with your own)');
    expect(md).toContain('export DOMAINS_APP_SKYGATE="');
    expect(md).toContain('kubectl apply -f - <<EOF');
    expect(md).not.toContain('envsubst');
    expect(md).not.toContain('Values used in this demo');
  });

  test('lists credentials required by feature sidecars of selected use cases and walkthroughs, deduped by name', async () => {
    const writeSidecar = (name, varName) => {
      mkdirSync(join(root, 'features', name), { recursive: true });
      writeFileSync(
        join(root, 'features', name, 'runbook.js'),
        [
          `export function envVarsFor() { return [{ name: '${varName}', required: true, description: '${name} secret' }]; }`,
          `export function generate() { return 'uses \${${varName}}'; }`,
          '',
        ].join('\n'),
      );
    };
    writeSidecar('usecase-secret', 'USECASE_SECRET');
    writeSidecar('walkthrough-secret', 'WALKTHROUGH_SECRET');
    writeFileSync(
      join(root, 'config', 'usecases', 'demo.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  features:',
        '    - { name: usecase-secret }',
        '    - { name: usecase-secret, instanceName: again }',
        '',
      ].join('\n'),
    );
    const wtDir = join(root, 'config', 'walkthroughs');
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(
      join(wtDir, 'standalone-walkthrough.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: standalone-walkthrough',
        'spec:',
        '  screens:',
        '    - name: s1',
        '      title: Verify It',
        '      narration: x',
        '      setup:',
        '        - { name: walkthrough-secret }',
        '      steps: []',
        '',
      ].join('\n'),
    );

    const md = await new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: [],
      usecases: ['demo'],
      walkthroughs: ['standalone-walkthrough'],
      projectRoot: root,
    }).build();

    const envSection = md.slice(
      md.indexOf('## Environment Variables'),
      md.indexOf('## Prerequisites'),
    );
    expect(envSection).toContain('| `USECASE_SECRET` | Yes | usecase-secret secret |');
    expect(envSection).toContain('| `WALKTHROUGH_SECRET` | Yes | walkthrough-secret secret |');
    expect(envSection.split('`USECASE_SECRET`').length - 1).toBe(1);

    const exportBlock = envSection.slice(
      envSection.indexOf('<details>'),
      envSection.indexOf('</details>'),
    );
    expect(exportBlock).toContain('# Credentials');
    expect(exportBlock).toContain('export USECASE_SECRET=""');
    expect(exportBlock).toContain('export WALKTHROUGH_SECRET=""');
    expect(exportBlock.split('export USECASE_SECRET=').length - 1).toBe(1);
  });

  test('comments optional credentials out of the export block so pasting never blanks them', async () => {
    mkdirSync(join(root, 'features', 'optional-secret'), { recursive: true });
    writeFileSync(
      join(root, 'features', 'optional-secret', 'runbook.js'),
      [
        "export function envVarsFor() { return [{ name: 'OPTIONAL_SECRET', required: false, description: 'opt' }]; }",
        "export function generate() { return 'optional-secret'; }",
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'config', 'usecases', 'demo.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  features:',
        '    - { name: optional-secret }',
        '',
      ].join('\n'),
    );

    const md = await new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: [],
      usecases: ['demo'],
      walkthroughs: [],
      projectRoot: root,
    }).build();

    expect(md).toContain('# Optional\n# export OPTIONAL_SECRET=""');
    expect(md).not.toMatch(/^export OPTIONAL_SECRET=/m);
  });

  test('renders non-secret addon and feature envExportsFor values as a collapsible export block', async () => {
    writeFileSync(
      join(root, 'config', 'profiles', 'demo-profile.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Profile',
        'metadata:',
        '  name: demo-profile',
        'spec:',
        '  environment: local',
        '  kgateway: { version: "2.4.0" }',
        '  gatewayApi: { version: v1.6.1 }',
        '  addons:',
        '    - { name: cert-manager, namespace: cert-manager, version: "1.21.3" }',
        '',
      ].join('\n'),
    );
    mkdirSync(join(root, 'features', 'exporting-feature'), { recursive: true });
    writeFileSync(
      join(root, 'features', 'exporting-feature', 'runbook.js'),
      [
        "export function envExportsFor() { return [{ key: 'EXPORTING_FEATURE_VERSION', value: '9.9.9', group: 'versions' }]; }",
        "export function generate() { return 'exporting-feature'; }",
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'config', 'usecases', 'demo.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  features:',
        '    - { name: exporting-feature }',
        '    - { name: exporting-feature, instanceName: again }',
        '',
      ].join('\n'),
    );

    const md = await new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: ['cert-manager'],
      usecases: ['demo'],
      walkthroughs: [],
      projectRoot: root,
    }).build();

    const envSection = md.slice(
      md.indexOf('## Environment Variables'),
      md.indexOf('## Prerequisites'),
    );
    const details = envSection.slice(
      envSection.indexOf('<details>'),
      envSection.indexOf('</details>'),
    );
    expect(details).toContain('<summary>');
    expect(details).toContain('export CERT_MANAGER_VERSION="1.21.3"');
    expect(details).toContain('export EXPORTING_FEATURE_VERSION="9.9.9"');
    expect(details.split('EXPORTING_FEATURE_VERSION').length - 1).toBe(1);
    expect(details).not.toContain('CLOUDFLARE_API_TOKEN');
  });

  test("renders a use-case feature sidecar's own cleanup() in that lab's Cleanup subsection", async () => {
    mkdirSync(join(root, 'features', 'cleaning-feature'), { recursive: true });
    writeFileSync(
      join(root, 'features', 'cleaning-feature', 'runbook.js'),
      [
        "export function generate() { return 'cleaning-feature'; }",
        'export function cleanup(cfg) { return `remove ${cfg.instanceName} out-of-cluster state`; }',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'config', 'usecases', 'demo.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  features:',
        '    - { name: cleaning-feature, instanceName: realm-one }',
        '',
      ].join('\n'),
    );

    const md = await new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: [],
      usecases: ['demo'],
      walkthroughs: [],
      projectRoot: root,
    }).build();

    const cleanup = md.slice(md.indexOf('## Cleanup'));
    expect(cleanup.indexOf('remove realm-one out-of-cluster state')).toBeGreaterThan(
      cleanup.indexOf('### Lab 1: Demo'),
    );
    expect(cleanup.indexOf('remove realm-one out-of-cluster state')).toBeLessThan(
      cleanup.indexOf('kubectl delete namespace demo'),
    );
  });

  test('ends with a Cleanup section removing each selected use case and addon', async () => {
    writeFileSync(
      join(root, 'config', 'profiles', 'demo-profile.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Profile',
        'metadata:',
        '  name: demo-profile',
        'spec:',
        '  environment: local',
        '  kgateway: { version: "2.4.0" }',
        '  gatewayApi: { version: v1.6.1 }',
        '  addons:',
        '    - { name: cert-manager, namespace: cert-manager, version: "1.21.3" }',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'config', 'usecases', 'demo.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  features:',
        '    - { name: fake-route, instanceName: in-lab-namespace }',
        '    - { name: fake-route, instanceName: shared-route, config: { namespace: shared } }',
        '',
      ].join('\n'),
    );

    const md = await new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: ['cert-manager'],
      usecases: ['demo'],
      walkthroughs: [],
      projectRoot: root,
    }).build();

    const cleanupAt = md.indexOf('## Cleanup');
    expect(cleanupAt).toBeGreaterThan(md.indexOf('## Lab 1: Demo'));
    const cleanup = md.slice(cleanupAt);
    expect(cleanup).toContain('### Lab 1: Demo');
    expect(cleanup).toContain(
      'kubectl delete HTTPRoute shared-route -n shared --ignore-not-found=true',
    );
    expect(cleanup).toContain('kubectl delete namespace demo --ignore-not-found=true');
    expect(cleanup).not.toContain('in-lab-namespace');
    expect(cleanup).toContain('helm uninstall cert-manager -n cert-manager');
    expect(cleanup.indexOf('### Lab 1: Demo')).toBeLessThan(cleanup.indexOf('### cert-manager'));
  });

  test('a use case with a different spec.environment than the Profile is still genericized and its variables are defined', async () => {
    writeFileSync(
      join(root, 'config', 'environments', 'other.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Environment',
        'metadata:',
        '  name: other',
        'spec:',
        '  domains: { app: { walkthrough: walk.other.example.com } }',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'config', 'usecases', 'demo.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: UseCase',
        'metadata:',
        '  name: demo',
        'spec:',
        '  environment: other',
        '  features:',
        '    - { name: fake-feature, instanceName: one, config: { hostname: "{{env.domains.app.walkthrough}}" } }',
        '',
      ].join('\n'),
    );
    const builder = new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: [],
      usecases: ['demo'],
      walkthroughs: [],
      projectRoot: root,
    });
    const md = await builder.build();
    expect(md).not.toContain('walk.other.example.com');
    expect(md).toMatch(/^export DOMAINS_APP_WALKTHROUGH="walk\.example\.com"$/m);
  });

  test('build renders only the addons named in selection.addons, not every addon the Profile declares', async () => {
    writeFileSync(
      join(root, 'config', 'profiles', 'demo-profile.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Profile',
        'metadata:',
        '  name: demo-profile',
        'spec:',
        '  environment: local',
        '  kgateway: { version: "2.4.0" }',
        '  gatewayApi: { version: v1.6.1 }',
        '  addons:',
        '    - { name: cert-manager, namespace: cert-manager, version: "1.21.3" }',
        '    - { name: argo-rollouts, namespace: argo-rollouts, version: "2.43.0" }',
        '',
      ].join('\n'),
    );
    const builder = new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: ['cert-manager'],
      usecases: [],
      walkthroughs: [],
      projectRoot: root,
    });
    const md = await builder.build();
    expect(md).toContain('cert-manager');
    expect(md).not.toContain('argo-rollouts');
  });

  test('build prepends a Lab N heading of its own for a standalone walkthrough', async () => {
    const wtDir = join(root, 'config', 'walkthroughs');
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(
      join(wtDir, 'standalone-walkthrough.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: standalone-walkthrough',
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
    const builder = new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: [],
      usecases: [],
      walkthroughs: ['standalone-walkthrough'],
      projectRoot: root,
    });
    const md = await builder.build();
    expect(md).toContain('## Lab 1: Standalone Walkthrough');
    expect(md).toContain('Verify It');
  });

  test("nests a Test It walkthrough's screens and a standalone walkthrough's screens at the same H4 depth", async () => {
    const wtDir = join(root, 'config', 'walkthroughs');
    mkdirSync(wtDir, { recursive: true });
    const screenWalkthrough = (name, title) =>
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        `  name: ${name}`,
        'spec:',
        '  screens:',
        '    - name: s1',
        `      title: ${title}`,
        '      narration: x',
        '      steps: []',
        '',
      ].join('\n');
    writeFileSync(
      join(wtDir, 'demo-walkthrough.yaml'),
      screenWalkthrough('demo-walkthrough', 'Linked Screen'),
    );
    writeFileSync(
      join(wtDir, 'standalone-walkthrough.yaml'),
      screenWalkthrough('standalone-walkthrough', 'Standalone Screen'),
    );
    writeFileSync(
      join(root, 'config', 'usecases', 'demo.yaml'),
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

    const md = await new RunbookBuilder({
      title: 'Demo Runbook',
      profile: {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      },
      addons: [],
      usecases: ['demo'],
      walkthroughs: ['standalone-walkthrough'],
      projectRoot: root,
    }).build();

    // Headings outside fenced code blocks, in document order.
    const headings = [];
    let inFence = false;
    for (const line of md.split('\n')) {
      if (line.startsWith('```')) inFence = !inFence;
      const match = !inFence && line.match(/^(#{1,6}) (.+)$/);
      if (match) headings.push({ level: match[1].length, text: match[2] });
    }
    const levelOf = text => headings.find(h => h.text === text)?.level;
    const indexOf = text => headings.findIndex(h => h.text === text);

    expect(levelOf('Lab 1: Demo')).toBe(2);
    expect(levelOf('Test It')).toBe(3);
    expect(levelOf('Linked Screen')).toBe(4);
    expect(indexOf('Linked Screen')).toBeGreaterThan(indexOf('Test It'));
    expect(levelOf('Lab 2: Standalone Walkthrough')).toBe(2);
    expect(levelOf('Walkthrough')).toBe(3);
    expect(levelOf('Standalone Screen')).toBe(4);
    expect(indexOf('Standalone Screen')).toBeGreaterThan(indexOf('Walkthrough'));
    expect(indexOf('Walkthrough')).toBeGreaterThan(indexOf('Lab 2: Standalone Walkthrough'));
    for (let i = 1; i < headings.length; i++) {
      expect(headings[i].level - headings[i - 1].level).toBeLessThanOrEqual(1);
    }
  });

  describe('gateway ref', () => {
    const profileFile = () => join(root, 'config', 'profiles', 'demo-profile.yaml');
    let origGatewayRef;

    beforeEach(() => {
      origGatewayRef = FeatureManager.gatewayRef;
      FeatureManager.gatewayRef = null;
      writeFileSync(
        join(root, 'config', 'usecases', 'demo.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: UseCase',
          'metadata:',
          '  name: demo',
          'spec:',
          '  features:',
          '    - { name: fake-route, instanceName: demo-route }',
          '',
        ].join('\n'),
      );
      const wtDir = join(root, 'config', 'walkthroughs');
      mkdirSync(wtDir, { recursive: true });
      writeFileSync(
        join(wtDir, 'standalone-walkthrough.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: Walkthrough',
          'metadata:',
          '  name: standalone-walkthrough',
          'spec:',
          '  screens:',
          '    - name: s1',
          '      title: Verify It',
          '      narration: x',
          '      setup:',
          '        - { name: fake-route, config: { instanceName: walkthrough-route } }',
          '      steps:',
          '        - kind: http',
          '          label: Check',
          '          url: https://example.test/',
          '',
        ].join('\n'),
      );
    });

    afterEach(() => {
      FeatureManager.gatewayRef = origGatewayRef;
    });

    function writeSkygateProfile() {
      writeFileSync(
        profileFile(),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: Profile',
          'metadata:',
          '  name: demo-profile',
          'spec:',
          '  environment: local',
          '  kgateway: { version: "2.4.0" }',
          '  gatewayApi: { version: v1.6.1 }',
          '  skygateGateway: { hostnames: ["{{env.domains.app.skygate}}"] }',
          '  addons: []',
          '',
        ].join('\n'),
      );
    }

    /** Returns the parentRefs name rendered for the HTTPRoute named `routeName`. */
    function parentRefFor(md, routeName) {
      const start = md.indexOf(`name: ${routeName}`);
      expect(start).toBeGreaterThanOrEqual(0);
      return md.slice(start).match(/parentRefs:\n\s+- name: (\S+)/)[1];
    }

    function selection(overrides) {
      return {
        title: 'Demo Runbook',
        profile: { name: 'demo-profile', file: profileFile() },
        addons: [],
        usecases: [],
        walkthroughs: [],
        projectRoot: root,
        ...overrides,
      };
    }

    test('use-case routes target skygate-gateway when the Profile declares skygateGateway.hostnames', async () => {
      writeSkygateProfile();
      const md = await new RunbookBuilder(selection({ usecases: ['demo'] })).build();
      expect(parentRefFor(md, 'demo-route')).toBe('skygate-gateway');
    });

    test('a post-Gateway addon route (dev-portal) targets skygate-gateway when the Profile declares one', async () => {
      writeFileSync(
        profileFile(),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: Profile',
          'metadata:',
          '  name: demo-profile',
          'spec:',
          '  environment: local',
          '  kgateway: { version: "2.4.0" }',
          '  gatewayApi: { version: v1.6.1 }',
          '  skygateGateway: { hostnames: ["{{env.domains.app.skygate}}"] }',
          '  addons:',
          '    - { name: dev-portal, namespace: kgateway-system, config: { hostname: "{{env.domains.app.skygate}}" } }',
          '',
        ].join('\n'),
      );
      const md = await new RunbookBuilder(selection({ addons: ['dev-portal'] })).build();
      expect(parentRefFor(md, 'portal\n')).toBe('skygate-gateway');
    });

    test('use-case routes stay on kgw-gateway when the Profile declares no skygateGateway', async () => {
      const md = await new RunbookBuilder(selection({ usecases: ['demo'] })).build();
      expect(parentRefFor(md, 'demo-route')).toBe('kgw-gateway');
    });

    test("a standalone walkthrough rendered after a use case is unaffected by the use case's skygate-gateway ref", async () => {
      writeSkygateProfile();
      const md = await new RunbookBuilder(
        selection({ usecases: ['demo'], walkthroughs: ['standalone-walkthrough'] }),
      ).build();
      expect(parentRefFor(md, 'demo-route')).toBe('skygate-gateway');
      expect(parentRefFor(md, 'walkthrough-route')).toBe('kgw-gateway');
    });

    test('a standalone walkthrough whose preProvision skygate declares a hostname routes through that dedicated Gateway', async () => {
      FeatureManager.register('skygate', SkygateFeature);
      writeFileSync(
        join(root, 'config', 'walkthroughs', 'standalone-walkthrough.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: Walkthrough',
          'metadata:',
          '  name: standalone-walkthrough',
          'spec:',
          '  preProvision:',
          '    - { name: skygate, config: { instanceName: skygate-walkthrough, hostname: demo.example.test } }',
          '  screens:',
          '    - name: s1',
          '      title: Verify It',
          '      narration: x',
          '      setup:',
          '        - { name: fake-route, config: { instanceName: walkthrough-route } }',
          '      steps: []',
          '',
        ].join('\n'),
      );
      writeSkygateProfile();
      const md = await new RunbookBuilder(
        selection({ usecases: ['demo'], walkthroughs: ['standalone-walkthrough'] }),
      ).build();
      expect(parentRefFor(md, 'demo-route')).toBe('skygate-gateway');
      expect(parentRefFor(md, 'walkthrough-route')).toBe('skygate-walkthrough-gateway');
    });

    test("use-case cleanup is rendered against the use case's own Gateway ref, not one a walkthrough's preProvision moved it to", async () => {
      FeatureManager.register('skygate', SkygateFeature);
      FeatureManager.register('fake-gateway-context', FakeGatewayContextFeature);
      writeFileSync(
        join(root, 'config', 'usecases', 'demo.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: UseCase',
          'metadata:',
          '  name: demo',
          'spec:',
          '  features:',
          '    - { name: fake-gateway-context }',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(root, 'config', 'walkthroughs', 'standalone-walkthrough.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: Walkthrough',
          'metadata:',
          '  name: standalone-walkthrough',
          'spec:',
          '  preProvision:',
          '    - { name: skygate, config: { instanceName: skygate-walkthrough, hostname: demo.example.test } }',
          '  screens:',
          '    - name: s1',
          '      title: Verify It',
          '      narration: x',
          '      steps: []',
          '',
        ].join('\n'),
      );
      writeSkygateProfile();
      const md = await new RunbookBuilder(
        selection({ usecases: ['demo'], walkthroughs: ['standalone-walkthrough'] }),
      ).build();
      const cleanup = md.slice(md.indexOf('## Cleanup'));
      const useCaseCleanup = cleanup.slice(
        cleanup.indexOf('### Lab 1: Demo'),
        cleanup.indexOf('kubectl delete namespace demo'),
      );
      expect(useCaseCleanup).toContain('kubectl delete Gateway skygate-gateway');
      expect(useCaseCleanup).not.toContain('skygate-walkthrough-gateway');
    });

    test("the Cleanup section removes what a selected walkthrough leaves applied, as its own lab, before the use cases'", async () => {
      const md = await new RunbookBuilder(
        selection({ usecases: ['demo'], walkthroughs: ['standalone-walkthrough'] }),
      ).build();
      const cleanup = md.slice(md.indexOf('## Cleanup'));
      const walkthroughAt = cleanup.indexOf(
        '### Lab 2: Standalone Walkthrough\n\n```bash\nkubectl delete HTTPRoute walkthrough-route -n kgateway-system --ignore-not-found=true\n```',
      );
      expect(walkthroughAt).toBeGreaterThan(-1);
      expect(walkthroughAt).toBeLessThan(cleanup.indexOf('### Lab 1: Demo'));
    });

    test("restores FeatureManager's gateway ref to whatever it was before build()", async () => {
      writeSkygateProfile();
      FeatureManager.gatewayRef = { name: 'pre-existing', namespace: 'elsewhere' };
      await new RunbookBuilder(selection({ usecases: ['demo'] })).build();
      expect(FeatureManager.gatewayRef).toEqual({ name: 'pre-existing', namespace: 'elsewhere' });

      FeatureManager.gatewayRef = null;
      await new RunbookBuilder(selection({ usecases: ['demo'] })).build();
      expect(FeatureManager.gatewayRef).toBe(null);
    });
  });

  describe('infra state', () => {
    let origOutputBase;
    const ARN = 'arn:aws:iam::123456789012:role/alb-controller';

    beforeEach(() => {
      origOutputBase = process.env.KGW_FK_OUTPUT_BASE;
      process.env.KGW_FK_OUTPUT_BASE = join(root, '._output', 'infra');
    });

    afterEach(() => {
      if (origOutputBase === undefined) delete process.env.KGW_FK_OUTPUT_BASE;
      else process.env.KGW_FK_OUTPUT_BASE = origOutputBase;
    });

    async function provisionDemoCluster(infraName) {
      await InfraStateManager.setProvisioned(infraName, 'eks', [
        {
          name: 'demo',
          context: 'demo-ctx',
          cluster: 'demo-cluster',
          iam: { albControllerRoleArn: ARN },
        },
      ]);
    }

    test('resolves {{infra.clusters.*}} against provisioned infra state, genericized to placeholders', async () => {
      await provisionDemoCluster('demo-infra');
      writeFileSync(
        join(root, 'config', 'profiles', 'demo-profile.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: Profile',
          'metadata:',
          '  name: demo-profile',
          'spec:',
          '  environment: local',
          '  infra: demo-infra',
          '  kgateway: { version: "2.4.0" }',
          '  gatewayApi: { version: v1.6.1 }',
          '  addons:',
          '    - name: aws-load-balancer-controller',
          '      namespace: kube-system',
          '      config:',
          "        clusterName: '{{infra.clusters.demo.cluster}}'",
          "        serviceAccountRoleArn: '{{infra.clusters.demo.iam.albControllerRoleArn}}'",
          '',
        ].join('\n'),
      );
      const md = await new RunbookBuilder({
        title: 'Demo Runbook',
        profile: {
          name: 'demo-profile',
          file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
        },
        addons: ['aws-load-balancer-controller'],
        usecases: [],
        walkthroughs: [],
        projectRoot: root,
      }).build();

      expect(md).toContain('${INFRA_CLUSTERS_DEMO_CLUSTER}');
      expect(md).toContain('${INFRA_CLUSTERS_DEMO_IAM_ALBCONTROLLERROLEARN}');
      expect(md).toContain('export INFRA_CLUSTERS_DEMO_CLUSTER="my-cluster"');
      expect(md).not.toContain('demo-cluster');
      expect(md).not.toContain('123456789012');
      expect(md).not.toContain('demo-ctx');
    });

    test('builds against infra that was never provisioned, leaving the infra values for the reader to set', async () => {
      const profileFile = join(root, 'config', 'profiles', 'demo-profile.yaml');
      writeFileSync(
        profileFile,
        [
          'apiVersion: kgateway.demo/v1',
          'kind: Profile',
          'metadata:',
          '  name: demo-profile',
          'spec:',
          '  environment: local',
          '  infra: never-provisioned',
          '  kgateway: { version: "2.4.0" }',
          '  gatewayApi: { version: v1.6.1 }',
          '  addons:',
          '    - name: aws-load-balancer-controller',
          '      namespace: kube-system',
          '      config:',
          "        clusterName: '{{infra.clusters.demo.cluster}}'",
          "        serviceAccountRoleArn: '{{infra.clusters.demo.iam.albControllerRoleArn}}'",
          '',
        ].join('\n'),
      );
      const profile = { name: 'demo-profile', file: profileFile };

      const choices = await RunbookPicker.buildChoices(profile, root);
      expect(choices.filter(c => c.value?.type === 'addon').map(c => c.value.name)).toEqual([
        'aws-load-balancer-controller',
      ]);

      const md = await new RunbookBuilder({
        title: 'Demo Runbook',
        profile,
        addons: ['aws-load-balancer-controller'],
        usecases: [],
        walkthroughs: [],
        projectRoot: root,
      }).build();
      expect(md).not.toContain('{{infra');
      expect(md).not.toContain('unprovisioned');
      expect(md).toContain('clusterName="${INFRA_CLUSTERS_DEMO_CLUSTER}"');
      expect(md).toContain('export INFRA_CLUSTERS_DEMO_CLUSTER="my-cluster"');
      expect(md).toContain('export INFRA_CLUSTERS_DEMO_IAM_ALBCONTROLLERROLEARN="arn:aws:iam::');
    });

    test('the real eks-enterprise-kgateway-complete Profile builds against provisioned infra, leaking nothing private', async () => {
      await provisionDemoCluster('eks-single-cluster');
      const repoRoot = join(import.meta.dir, '..', '..');
      const profileFile = join(
        repoRoot,
        'config',
        'profiles',
        'eks-enterprise-kgateway-complete.yaml',
      );
      EnvironmentManager.ENVIRONMENTS_DIR = join(repoRoot, 'config', 'environments');
      const profile = await ProfileManager.load(profileFile);

      const md = await new RunbookBuilder({
        title: 'EKS Runbook',
        profile: { name: 'eks-enterprise-kgateway-complete', file: profileFile },
        addons: profile.addons.map(a => a.name),
        usecases: [],
        walkthroughs: [],
        projectRoot: repoRoot,
      }).build();

      expect(md).toContain('${INFRA_CLUSTERS_DEMO_CLUSTER}');
      for (const privateValue of [
        'demo-cluster',
        '123456789012',
        'aws-dev.example.com',
        'Z0123456789EXAMPLE',
        'kgw-aws-dev',
      ]) {
        expect(md).not.toContain(privateValue);
      }
    });
  });

  describe('RunbookPicker.buildChoices', () => {
    test('offers only addons the selected profile declares', async () => {
      writeFileSync(
        join(root, 'config', 'profiles', 'demo-profile.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: Profile',
          'metadata:',
          '  name: demo-profile',
          'spec:',
          '  environment: local',
          '  kgateway: { version: "2.4.0" }',
          '  gatewayApi: { version: v1.6.1 }',
          '  addons:',
          '    - { name: cert-manager, namespace: cert-manager }',
          '',
        ].join('\n'),
      );
      const profile = {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      };
      const choices = await RunbookPicker.buildChoices(profile, root);
      const addonChoices = choices.filter(c => c.value?.type === 'addon');
      expect(addonChoices.map(c => c.value.name)).toEqual(['cert-manager']);
    });

    test('offers use cases grouped by pillar and standalone walkthroughs, never a walkthrough with a linking use case', async () => {
      writeFileSync(
        join(root, 'config', 'usecases', 'portal-demo.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: UseCase',
          'metadata:',
          '  name: portal-demo',
          'spec:',
          '  testWith: portal-demo-walkthrough',
          '  features: []',
          '',
        ].join('\n'),
      );
      const wtDir = join(root, 'config', 'walkthroughs');
      mkdirSync(wtDir, { recursive: true });
      writeFileSync(
        join(wtDir, 'portal-demo-walkthrough.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: Walkthrough',
          'metadata:',
          '  name: portal-demo-walkthrough',
          'spec:',
          '  screens: []',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(wtDir, 'standalone-walkthrough.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: Walkthrough',
          'metadata:',
          '  name: standalone-walkthrough',
          'spec:',
          '  screens: []',
          '',
        ].join('\n'),
      );

      const profile = {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      };
      const choices = await RunbookPicker.buildChoices(profile, root);
      const walkthroughChoices = choices.filter(c => c.value?.type === 'walkthrough');
      expect(walkthroughChoices.map(c => c.value.name)).toEqual(['standalone-walkthrough']);
    });

    test('groups use cases by their pillar via a Separator per pillar', async () => {
      writeFileSync(
        join(root, 'config', 'usecases', 'auth-jwt.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: UseCase',
          'metadata:',
          '  name: auth-jwt',
          'spec:',
          '  features: []',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(root, 'config', 'usecases', 'routing-canary.yaml'),
        [
          'apiVersion: kgateway.demo/v1',
          'kind: UseCase',
          'metadata:',
          '  name: routing-canary',
          'spec:',
          '  features: []',
          '',
        ].join('\n'),
      );

      const profile = {
        name: 'demo-profile',
        file: join(root, 'config', 'profiles', 'demo-profile.yaml'),
      };
      const choices = await RunbookPicker.buildChoices(profile, root);
      const pillarLabels = choices.filter(c => c?.type === 'separator').map(c => c.separator);
      // Routing comes before Auth in pillar order, regardless of file/alphabetical order.
      const routingIndex = pillarLabels.findIndex(label => String(label).includes('Routing'));
      const authIndex = pillarLabels.findIndex(label => String(label).includes('Auth'));
      expect(routingIndex).toBeGreaterThanOrEqual(0);
      expect(authIndex).toBeGreaterThanOrEqual(0);
      expect(routingIndex).toBeLessThan(authIndex);
    });
  });
});

describe('slugify', () => {
  test('lowercases, strips punctuation, and replaces spaces with hyphens', () => {
    expect(slugify('Lab 1: Routing Canary!')).toBe('lab-1-routing-canary');
  });
});
