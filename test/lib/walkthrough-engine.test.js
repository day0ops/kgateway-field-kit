import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { KubernetesHelper } from '../../src/lib/common.js';
import { WalkthroughEngine } from '../../src/lib/walkthrough-engine.js';

class RecordingFeature extends Feature {
  async deploy() {
    RecordingFeature.deployed.push({ name: this.name, config: this.config });
  }

  async cleanup() {
    RecordingFeature.cleaned.push({ name: this.name, config: this.config });
  }
}
RecordingFeature.deployed = [];
RecordingFeature.cleaned = [];

function buildWalkthrough() {
  return {
    screens: [
      {
        name: 'one',
        setup: [{ name: 'recording-feature', config: { step: 'one' } }],
        steps: [
          { kind: 'http', method: 'GET', url: 'http://example.com/a', expectStatus: 200 },
          { kind: 'http', method: 'GET', url: 'http://example.com/b', expectStatus: 200 },
        ],
      },
      {
        name: 'two',
        setup: [{ name: 'recording-feature', config: { step: 'two' } }],
        steps: [{ kind: 'http', method: 'GET', url: 'http://example.com/c', expectStatus: 200 }],
      },
    ],
    credentials: {},
    preProvision: [],
  };
}

let originalFetch, originalFeatures, originalKubectl;

beforeEach(() => {
  RecordingFeature.deployed = [];
  RecordingFeature.cleaned = [];
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.register('recording-feature', RecordingFeature);
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('ok', { status: 200 });
  originalKubectl = KubernetesHelper.kubectl;
  // The engine drives FeatureManager.deploy's live (non-dry-run) path, which calls
  // KubernetesHelper.ensureNamespace - stub it so this test never issues a real kubectl
  // call against whatever cluster context happens to be ambient in the environment.
  KubernetesHelper.kubectl = async () => ({ stdout: 'Active', exitCode: 0 });
});

afterEach(() => {
  FeatureManager.features = originalFeatures;
  globalThis.fetch = originalFetch;
  KubernetesHelper.kubectl = originalKubectl;
});

describe('WalkthroughEngine navigation', () => {
  test('starts at screen 0, step 0, with no setup applied yet', () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    expect(engine.screenIndex).toBe(0);
    expect(engine.stepIndex).toBe(0);
    expect(RecordingFeature.deployed).toEqual([]);
  });

  test('the first handleRight on a screen applies its setup and previews the first step, in the same press', async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.handleRight(); // applies screen 0's setup and previews step 0

    // Setup is applied twice per feature: a side-effect-free dry-run (to capture YAML for
    // display) followed by the real, live apply.
    expect(RecordingFeature.deployed).toEqual([
      {
        name: 'recording-feature',
        config: { step: 'one', namespace: FeatureManager.getDefaultNamespace(), dryRun: true },
      },
      {
        name: 'recording-feature',
        config: { step: 'one', namespace: FeatureManager.getDefaultNamespace() },
      },
    ]);
    expect(engine.getStepResult()).toMatchObject({
      kind: 'http',
      request: { method: 'GET', url: 'http://example.com/a' },
    });
    expect(engine.getStepResult().status).toBeUndefined();
    expect(engine.isResponseRevealed()).toBe(false);
    expect(engine.stepIndex).toBe(0);
  });

  test('previewing a step never fires its request - only the next press does', async () => {
    let fetchCallCount = 0;
    globalThis.fetch = async () => {
      fetchCallCount += 1;
      return new Response('ok', { status: 200 });
    };

    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.handleRight(); // applies screen 0's setup and previews step 0

    expect(fetchCallCount).toBe(0);

    await engine.handleRight(); // fires step 0

    expect(fetchCallCount).toBe(1);
  });

  test('the press after previewing fires the step and reveals its response in the same press', async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.handleRight(); // applies screen 0's setup and previews step 0
    await engine.handleRight(); // fires step 0 and reveals its response

    expect(engine.getStepResult()).toMatchObject({ status: 200 });
    expect(engine.isResponseRevealed()).toBe(true);
    expect(engine.stepIndex).toBe(0);
  });

  test('handleRight advances to the next step only once it has been fired', async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.handleRight(); // applies screen 0's setup and previews step 0
    await engine.handleRight(); // fires step 0 and reveals its response
    await engine.handleRight(); // advances to step 1

    expect(engine.stepIndex).toBe(1);
    expect(engine.getStepResult()).toBeNull();
    expect(engine.isResponseRevealed()).toBe(false);
  });

  test('crossing a screen boundary moves there without applying its setup yet', async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.handleRight(); // applies screen 0's setup and previews step 0
    await engine.handleRight(); // fires step 0
    await engine.handleRight(); // advances to step 1
    await engine.handleRight(); // previews step 1's request
    await engine.handleRight(); // fires step 1
    await engine.handleRight(); // crosses into screen 1 - setup not applied yet

    expect(engine.screenIndex).toBe(1);
    expect(engine.stepIndex).toBe(0);
    expect(engine.getAppliedYaml()).toBeNull();
    expect(RecordingFeature.deployed.map(d => d.config.step)).toEqual(['one', 'one']);
  });

  test('after crossing into a new screen, the next press applies its setup and previews its first step, in the same press', async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.handleRight(); // applies screen 0's setup and previews step 0
    await engine.handleRight(); // fires step 0
    await engine.handleRight(); // advances to step 1
    await engine.handleRight(); // previews step 1's request
    await engine.handleRight(); // fires step 1
    await engine.handleRight(); // crosses into screen 1 - setup not applied yet
    await engine.handleRight(); // applies screen 1's setup and previews its first step

    expect(RecordingFeature.deployed.map(d => d.config.step)).toEqual(['one', 'one', 'two', 'two']);
    expect(engine.getStepResult()).toMatchObject({
      kind: 'http',
      request: { method: 'GET', url: 'http://example.com/c' },
    });
    expect(engine.getStepResult().status).toBeUndefined();
    expect(engine.isResponseRevealed()).toBe(false);
  });

  test("the press after that fires screen 1's first step and reveals its response", async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.handleRight(); // applies screen 0's setup and previews step 0
    await engine.handleRight(); // fires step 0
    await engine.handleRight(); // advances to step 1
    await engine.handleRight(); // previews step 1's request
    await engine.handleRight(); // fires step 1
    await engine.handleRight(); // crosses into screen 1 - setup not applied yet
    await engine.handleRight(); // applies screen 1's setup and previews its first step
    await engine.handleRight(); // fires screen 1's first step

    expect(engine.getStepResult()).toMatchObject({ status: 200 });
    expect(engine.isResponseRevealed()).toBe(true);
  });

  test('jumpToScreen applies cumulative setup for every screen up to and including the target', async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.jumpToScreen(1);

    expect(engine.screenIndex).toBe(1);
    expect(engine.stepIndex).toBe(0);
    expect(RecordingFeature.deployed.map(d => d.config.step)).toEqual(['one', 'one', 'two', 'two']);
  });

  test('re-entering an already-applied screen (jumping back to it again) re-runs its setup fresh', async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.jumpToScreen(1); // screen 0 + screen 1 setup: 4 deploy calls
    await engine.handleLeft();
    await engine.jumpToScreen(1); // re-entering screen 1: 2 more deploy calls

    expect(RecordingFeature.deployed).toHaveLength(6);
  });

  test('re-entering a screen clears its cached step results, so the next press previews fresh instead of replaying the old response', async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.jumpToScreen(1);
    await engine.handleRight(); // previews screen 1's only step
    await engine.handleRight(); // fires it, reveals response
    expect(engine.getStepResult()).toMatchObject({ status: 200 });

    await engine.handleLeft(); // back into screen 0
    await engine.jumpToScreen(1); // re-enter screen 1

    expect(engine.getStepResult()).toBeNull();
    expect(engine.isResponseRevealed()).toBe(false);
  });

  test("handleLeft from screen 1 step 0 goes back to screen 0's last step", async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.jumpToScreen(1);
    await engine.handleLeft();

    expect(engine.screenIndex).toBe(0);
    expect(engine.stepIndex).toBe(1);
  });

  test("emits running then change while handleRight applies a screen's setup and previews its first step", async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    const events = [];
    engine.on('change', () => events.push('change'));
    engine.on('running', () => events.push('running'));

    await engine.handleRight();

    // Emitted twice: once for the apply-batch itself, once more from the step-0 preview
    // that now runs in the same press.
    expect(events).toEqual(['running', 'running', 'change']);
  });
});

describe('WalkthroughEngine.getAppliedYaml', () => {
  class ResourceFeature extends Feature {
    async deploy() {
      await this.applyResource({
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: { name: this.config.step, namespace: this.namespace },
      });
    }

    async cleanup() {}
  }

  beforeEach(() => {
    FeatureManager.register('resource-feature', ResourceFeature);
  });

  function buildResourceWalkthrough() {
    return {
      screens: [
        {
          name: 'one',
          setup: [{ name: 'resource-feature', config: { step: 'config-one' } }],
          steps: [{ kind: 'http', method: 'GET', url: 'http://example.com/a', expectStatus: 200 }],
        },
      ],
      credentials: {},
      preProvision: [],
    };
  }

  test("is null before a screen's setup has been applied", () => {
    const engine = new WalkthroughEngine(buildResourceWalkthrough());
    expect(engine.getAppliedYaml()).toBeNull();
  });

  test("captures the real applied YAML once a screen's setup runs, without applying it twice", async () => {
    const applyYamlCalls = [];
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalApplyYaml = KubernetesHelper.applyYaml;
    KubernetesHelper.applyYaml = async yamlContent => applyYamlCalls.push(yamlContent);

    try {
      const engine = new WalkthroughEngine(buildResourceWalkthrough());
      await engine.ensureAppliedThrough(0);

      const yaml = engine.getAppliedYaml(0);
      expect(yaml).toContain('kind: ConfigMap');
      expect(yaml).toContain('name: config-one');
      // The dry-run pass that produced this YAML must never call the real kubectl-apply path.
      expect(applyYamlCalls).toHaveLength(1);
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
    }
  });

  test('separates multiple applied docs with a blank-line-padded "---"', async () => {
    const walkthrough = {
      screens: [
        {
          name: 'one',
          setup: [
            { name: 'resource-feature', config: { step: 'config-one' } },
            { name: 'resource-feature', config: { step: 'config-two' } },
          ],
          steps: [{ kind: 'http', method: 'GET', url: 'http://example.com/a', expectStatus: 200 }],
        },
      ],
      credentials: {},
      preProvision: [],
    };
    const engine = new WalkthroughEngine(walkthrough);
    await engine.ensureAppliedThrough(0);

    const [first, second] = engine.getAppliedYaml(0).split('\n\n---\n\n');
    expect(first).toContain('name: config-one');
    expect(second).toContain('name: config-two');
  });

  test("does not render its own spinner output when applying a screen's setup (would corrupt an already-mounted TUI)", async () => {
    const { SpinnerLogger } = await import('../../src/lib/common.js');
    let spinnerConstructed = false;
    const OriginalSpinnerLogger = SpinnerLogger.prototype.start;
    SpinnerLogger.prototype.start = function (...args) {
      spinnerConstructed = true;
      return OriginalSpinnerLogger.apply(this, args);
    };

    try {
      const engine = new WalkthroughEngine(buildResourceWalkthrough());
      await engine.ensureAppliedThrough(0);
      expect(spinnerConstructed).toBe(false);
    } finally {
      SpinnerLogger.prototype.start = OriginalSpinnerLogger;
    }
  });
});

describe('WalkthroughEngine.ensureAppliedThrough teardown', () => {
  function buildTeardownWalkthrough() {
    return {
      screens: [
        {
          name: 'one',
          setup: [{ name: 'recording-feature', config: { step: 'one' } }],
          steps: [{ kind: 'http', method: 'GET', url: 'http://example.com/a', expectStatus: 200 }],
        },
        {
          name: 'two',
          teardown: [{ name: 'recording-feature', config: { step: 'one' } }],
          setup: [{ name: 'recording-feature', config: { step: 'two' } }],
          steps: [{ kind: 'http', method: 'GET', url: 'http://example.com/b', expectStatus: 200 }],
        },
      ],
      credentials: {},
      preProvision: [],
    };
  }

  test("cleans up a screen's declared teardown feature when that screen is first reached", async () => {
    const engine = new WalkthroughEngine(buildTeardownWalkthrough());
    await engine.ensureAppliedThrough(1);
    expect(RecordingFeature.cleaned).toHaveLength(1);
    expect(RecordingFeature.cleaned[0]).toMatchObject({
      name: 'recording-feature',
      config: { step: 'one' },
    });
  });

  test('runs teardown before setup, and never re-runs it once the screen is already applied', async () => {
    const order = [];
    class OrderedFeature extends RecordingFeature {
      async deploy() {
        order.push(`deploy:${this.config.step}`);
      }

      async cleanup() {
        order.push(`cleanup:${this.config.step}`);
      }
    }
    FeatureManager.register('recording-feature', OrderedFeature);

    const engine = new WalkthroughEngine(buildTeardownWalkthrough());
    await engine.ensureAppliedThrough(1);
    await engine.ensureAppliedThrough(1);

    // Each setup entry's deploy() runs twice per screen (a dry-run pass to capture display
    // YAML, then the real apply) - pre-existing engine behavior, unrelated to teardown.
    expect(order).toEqual(['deploy:one', 'deploy:one', 'cleanup:one', 'deploy:two', 'deploy:two']);
  });

  test('a screen with no teardown entry cleans up nothing', async () => {
    const engine = new WalkthroughEngine(buildWalkthrough());
    await engine.ensureAppliedThrough(1);
    expect(RecordingFeature.cleaned).toEqual([]);
  });

  test('does not render its own spinner output when cleaning up (would corrupt an already-mounted TUI)', async () => {
    const { SpinnerLogger } = await import('../../src/lib/common.js');
    let spinnerConstructed = false;
    const originalStart = SpinnerLogger.prototype.start;
    SpinnerLogger.prototype.start = function (...args) {
      spinnerConstructed = true;
      return originalStart.apply(this, args);
    };

    try {
      const engine = new WalkthroughEngine(buildTeardownWalkthrough());
      await engine.ensureAppliedThrough(1);
      expect(spinnerConstructed).toBe(false);
    } finally {
      SpinnerLogger.prototype.start = originalStart;
    }
  });

  test('stepping forward past a screen again (via advance, not just jumpToScreen) re-runs its teardown', async () => {
    const engine = new WalkthroughEngine(buildTeardownWalkthrough());
    await engine.jumpToScreen(1); // first pass: teardown + setup for screen 1
    await engine.jumpToScreen(0); // back to screen 0
    await engine.advance(); // crosses the boundary into screen 1 - setup/teardown not re-applied yet
    await engine.handleRight(); // the next press is what actually re-applies it

    expect(RecordingFeature.cleaned).toHaveLength(2);
  });
});

describe('WalkthroughEngine prompt steps', () => {
  function buildPromptWalkthrough() {
    return {
      screens: [
        {
          name: 'prompt',
          steps: [{ kind: 'prompt', variableName: 'apiKey', label: 'Paste API key' }],
        },
        {
          name: 'use',
          steps: [
            {
              kind: 'http',
              method: 'GET',
              url: 'http://example.com/a',
              headers: { 'api-key': '{{vars.apiKey}}' },
            },
          ],
        },
      ],
      credentials: {},
      preProvision: [],
    };
  }

  test('handleRight is a no-op on an un-submitted prompt step - it does not fire or advance', async () => {
    const engine = new WalkthroughEngine(buildPromptWalkthrough());
    await engine.handleRight(); // applies setup only
    await engine.handleRight();

    expect(engine.getStepResult()).toBeNull();
    expect(engine.screenIndex).toBe(0);
    expect(engine.stepIndex).toBe(0);
  });

  test('submitPromptValue stores the variable, reveals the result, and lets the next right-arrow advance', async () => {
    const engine = new WalkthroughEngine(buildPromptWalkthrough());
    await engine.handleRight();
    engine.submitPromptValue('abc123');

    expect(engine.variables.get('apiKey')).toBe('abc123');
    expect(engine.getStepResult().kind).toBe('prompt');
    expect(engine.isResponseRevealed()).toBe(true);

    await engine.handleRight();
    expect(engine.screenIndex).toBe(1);
    expect(engine.stepIndex).toBe(0);
  });

  test('previewCurrentStep passes engine.variables through so headers are substituted', async () => {
    const engine = new WalkthroughEngine(buildPromptWalkthrough());
    await engine.handleRight();
    engine.submitPromptValue('abc123');
    await engine.handleRight(); // advance to the http screen
    await engine.handleRight(); // apply setup for screen 1
    await engine.handleRight(); // preview the request

    expect(engine.getStepResult().request.headers).toEqual({ 'api-key': 'abc123' });
  });
});
