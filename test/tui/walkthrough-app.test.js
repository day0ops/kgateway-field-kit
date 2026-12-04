import { test, expect, describe, afterEach } from 'bun:test';
import React from 'react';
import { render, cleanup as cleanupInkTestingLibrary } from 'ink-testing-library';
import { render as inkRender } from 'ink';
import { EventEmitter } from 'node:events';
import { WalkthroughApp, isHttpSuccess, renderScrollbar } from '../../src/tui/WalkthroughApp.js';

// Neither ink-testing-library's own render() nor renderWithRows() below unmount on their own - an
// instance left running after its test ends was observed to interfere with later tests' live
// layout-measurement timing (confirmed: the same scroll test passes in isolation but fails after
// the file's earlier tests, which never unmount their ink-testing-library instances).
const renderedInstances = [];
afterEach(() => {
  cleanupInkTestingLibrary();
  for (const instance of renderedInstances) {
    instance.unmount();
  }
  renderedInstances.length = 0;
});

/**
 * ink-testing-library's own stdout mock never exposes `rows` (only `columns`), so the scroll
 * viewport - which needs a real terminal height to compute - never activates under it. This
 * renders directly with ink's own `render()` against a minimal stdout/stdin mock that does
 * report `rows`, modeled on ink-testing-library's own mocks.
 */
function renderWithRows(tree, rows) {
  class Stdout extends EventEmitter {
    columns = 100;
    rows = rows;
    frames = [];
    write = frame => {
      this.frames.push(frame);
    };

    lastFrame = () => this.frames.at(-1);
  }
  class Stdin extends EventEmitter {
    isTTY = true;
    data = null;
    setEncoding() {}
    setRawMode() {}
    resume() {}
    pause() {}
    ref() {}
    unref() {}
    // Ink reads input via the 'readable' + read() pair (not a raw 'data' payload) - a `read()`
    // that doesn't return the written bytes means every keypress is silently dropped.
    read = () => {
      const { data } = this;
      this.data = null;
      return data;
    };

    write = data => {
      this.data = data;
      this.emit('readable');
    };
  }
  const stdout = new Stdout();
  const stdin = new Stdin();
  const instance = inkRender(tree, {
    stdout,
    stdin,
    stderr: new EventEmitter(),
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  renderedInstances.push(instance);
  return { stdout, stdin };
}

function buildEngine(overrides = {}) {
  const engine = new EventEmitter();
  Object.assign(engine, {
    screenIndex: 0,
    stepIndex: 0,
    walkthrough: {
      screens: [
        {
          title: 'Plain HTTP Routing',
          narration: 'No TLS, no auth.',
          steps: [{ label: 'GET /v1/flights' }],
        },
      ],
    },
    getStepResult: () => null,
    getAppliedYaml: () => null,
    isResponseRevealed: () => true,
    handleRight: async () => {},
    handleLeft: async () => {},
    jumpToScreen: async () => {},
    ...overrides,
  });
  // Object.assign reads a getter's value once and copies it as a static property, rather than
  // installing it as a live accessor - defined separately so currentScreen/currentStep keep
  // tracking screenIndex/stepIndex after a test mutates them (the real WalkthroughEngine's class
  // getters don't have this problem; this is purely an artifact of building this mock with
  // Object.assign).
  Object.defineProperties(engine, {
    currentScreen: {
      configurable: true,
      get() {
        return this.walkthrough.screens[this.screenIndex];
      },
    },
    currentStep: {
      configurable: true,
      get() {
        return this.currentScreen.steps[this.stepIndex];
      },
    },
  });
  return engine;
}

describe('WalkthroughApp', () => {
  test('renders the current screen title, narration, and step label', () => {
    const engine = buildEngine();
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));

    expect(lastFrame()).toContain('Plain HTTP Routing');
    expect(lastFrame()).toContain('No TLS, no auth.');
    expect(lastFrame()).toContain('GET /v1/flights');
  });

  test('renders a boxed "kgateway" ASCII-art banner with the version underneath', () => {
    const engine = buildEngine();
    const { lastFrame } = render(
      React.createElement(WalkthroughApp, { engine, kgatewayVersion: '2.4.0' }),
    );
    const frame = lastFrame();

    expect(frame).toContain('version 2.4.0');
    expect(frame).toContain('╭'); // border around the header
    expect(frame).not.toContain('kgateway'); // the word itself only appears as ASCII-art glyphs
  });

  test('omits the header line when no kgateway version is resolved', () => {
    const engine = buildEngine();
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));

    expect(lastFrame()).not.toContain('kgateway');
  });

  test('renders "Lab n/total: <title>" instead of the old "Screen n/total:" prefix', () => {
    const engine = buildEngine({
      screenIndex: 2,
      walkthrough: {
        screens: Array.from({ length: 6 }, () => ({
          title: 'Plain HTTP Routing',
          narration: 'No TLS, no auth.',
          steps: [{ label: 'GET /v1/flights' }],
        })),
      },
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).not.toContain('Screen 3/6:');
    expect(frame).toContain('Lab 3/6: Plain HTTP Routing');
  });

  test('renders the applied YAML, labeled "What did we just apply?", once the response is revealed', () => {
    const engine = buildEngine({
      getAppliedYaml: () => 'apiVersion: gateway.networking.k8s.io/v1\nkind: HTTPRoute',
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));

    expect(lastFrame()).toContain('What did we just apply?');
    expect(lastFrame()).toContain('kind: HTTPRoute');
  });

  test('omits the "What did we just apply?" panel before a screen\'s setup has run', () => {
    const engine = buildEngine();
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));

    expect(lastFrame()).not.toContain('What did we just apply?');
  });

  test('withholds "What did we just apply?" until the response is revealed, even once the yaml is applied', () => {
    const engine = buildEngine({
      getAppliedYaml: () => 'kind: HTTPRoute',
      isResponseRevealed: () => false,
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));

    expect(lastFrame()).not.toContain('What did we just apply?');
  });

  test('right arrow calls engine.handleRight', async () => {
    let called = false;
    const engine = buildEngine({
      handleRight: async () => {
        called = true;
      },
    });
    const { stdin } = render(React.createElement(WalkthroughApp, { engine }));

    stdin.write('\x1B[C'); // right arrow
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(called).toBe(true);
  });

  test('a second right-arrow press while the first is still in flight is ignored', async () => {
    let callCount = 0;
    let resolveFirst;
    const engine = buildEngine({
      handleRight: async () => {
        callCount += 1;
        await new Promise(resolve => {
          resolveFirst = resolve;
        });
      },
    });
    const { stdin } = render(React.createElement(WalkthroughApp, { engine }));

    stdin.write('\x1B[C'); // first right arrow, starts an in-flight handleRight()
    await new Promise(resolve => setTimeout(resolve, 0));
    stdin.write('\x1B[C'); // second right arrow, fired before the first has resolved
    await new Promise(resolve => setTimeout(resolve, 0));

    resolveFirst();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(callCount).toBe(1);
  });

  test('renders an http step result with its request method/URL, headers, status, and the full (untruncated) response body', () => {
    const body = `${'a'.repeat(505)}SHOULD_APPEAR_IN_FULL`;
    const engine = buildEngine({
      getStepResult: () => ({
        kind: 'http',
        request: {
          method: 'GET',
          url: 'http://example.com/v1/flights',
          headers: { Authorization: 'Bearer token123' },
        },
        status: 200,
        passed: true,
        body,
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('GET http://example.com/v1/flights');
    expect(frame).toContain('Authorization: Bearer token123');
    expect(frame).toContain('Status: 200');
    expect(frame).toContain('SHOULD_APPEAR_IN_FULL');
    expect(frame).not.toContain('...');
  });

  test('pretty-prints a JSON response body', () => {
    const engine = buildEngine({
      getStepResult: () => ({
        kind: 'http',
        request: { method: 'GET', url: 'http://example.com/v1/flights', headers: {} },
        status: 200,
        passed: true,
        body: '{"flight":"AA123","status":"on-time"}',
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('"flight": "AA123"');
    expect(frame).toContain('"status": "on-time"');
  });

  test('leaves a non-JSON response body unchanged', () => {
    const engine = buildEngine({
      getStepResult: () => ({
        kind: 'http',
        request: { method: 'GET', url: 'http://example.com/v1/flights', headers: {} },
        status: 200,
        passed: true,
        body: 'plain text response',
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));

    expect(lastFrame()).toContain('plain text response');
  });

  test('renders only the Request panel until the response is revealed', () => {
    const engine = buildEngine({
      isResponseRevealed: () => false,
      getStepResult: () => ({
        kind: 'http',
        request: { method: 'GET', url: 'http://example.com/v1/flights', headers: {} },
        status: 200,
        passed: true,
        body: '{"ok":true}',
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('Request');
    expect(frame).toContain('GET http://example.com/v1/flights');
    expect(frame).not.toContain('Response');
    expect(frame).not.toContain('Status: 200');
  });

  test('renders "Connection failed" instead of a numeric status for a null status', () => {
    const engine = buildEngine({
      getStepResult: () => ({
        kind: 'http',
        request: { method: 'GET', url: 'http://example.com/v1/flights', headers: {} },
        status: null,
        passed: true,
        body: 'fetch failed',
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('Connection failed');
    expect(frame).toContain('fetch failed');
    expect(frame).not.toContain('Status: null');
  });

  test('renders the status for a non-2xx response that still matched expectStatus', () => {
    const engine = buildEngine({
      getStepResult: () => ({
        kind: 'http',
        request: { method: 'GET', url: 'http://example.com/v1/flights', headers: {} },
        status: 401,
        expectStatus: 401,
        passed: true,
        body: 'Jwt is missing',
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('Status: 401');
    expect(frame).toContain('Jwt is missing');
  });

  test('renders a non-GET request with its method before the URL', () => {
    const engine = buildEngine({
      getStepResult: () => ({
        kind: 'http',
        request: { method: 'POST', url: 'http://example.com/v1/flights', headers: {} },
        status: 201,
        passed: true,
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));

    expect(lastFrame()).toContain('POST http://example.com/v1/flights');
  });
});

describe('WalkthroughApp step description', () => {
  test('prefers step.description over step.label for the step index line, keeping the label on the "Executing Request" subline', () => {
    const engine = buildEngine({
      walkthrough: {
        screens: [
          {
            title: 'Plain HTTP Routing',
            narration: 'No TLS, no auth.',
            steps: [
              {
                label: 'GET /v1/flights',
                description: 'A single HTTPRoute, no TLS, no auth - anyone can reach it.',
              },
            ],
          },
        ],
      },
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('A single HTTPRoute, no TLS, no auth - anyone can reach it.');
    expect(frame).toContain('Executing Request: GET /v1/flights');
  });

  test('falls back to step.label for the step index line when no description is set', () => {
    const engine = buildEngine();
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('Step 1/1: GET /v1/flights');
    expect(frame).toContain('Executing Request: GET /v1/flights');
  });
});

describe('WalkthroughApp quit confirmation', () => {
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));

  test('pressing q asks for confirmation instead of quitting immediately', async () => {
    const engine = buildEngine();
    const { lastFrame, stdin } = render(React.createElement(WalkthroughApp, { engine }));

    stdin.write('q');
    await tick();

    expect(lastFrame()).toContain('Quit the walkthrough?');
  });

  test('any key other than y cancels the quit confirmation', async () => {
    const engine = buildEngine();
    const { lastFrame, stdin } = render(React.createElement(WalkthroughApp, { engine }));

    stdin.write('q');
    await tick();
    expect(lastFrame()).toContain('Quit the walkthrough?');

    stdin.write('n');
    await tick();

    expect(lastFrame()).not.toContain('Quit the walkthrough?');
    expect(lastFrame()).toContain('q quit');
  });

  test('confirming with y stops the app from reacting to further keys', async () => {
    let rightPresses = 0;
    const engine = buildEngine({
      handleRight: async () => {
        rightPresses += 1;
      },
    });
    const { stdin } = render(React.createElement(WalkthroughApp, { engine }));

    stdin.write('q');
    await tick();
    stdin.write('y');
    await tick();
    stdin.write('\x1B[C'); // right arrow
    await tick();

    expect(rightPresses).toBe(0);
  });
});

describe('WalkthroughApp traffic-split step rendering', () => {
  test('shows the request being fired alongside the tally once the response is revealed', () => {
    const engine = buildEngine({
      getStepResult: () => ({
        kind: 'traffic-split',
        request: { method: 'GET', url: 'http://example.com/v1/flights', headers: {} },
        tally: { blue: 17, green: 3 },
        requestCount: 20,
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('Request (× 20)');
    expect(frame).toContain('GET http://example.com/v1/flights');
    expect(frame).toContain('Traffic Split');
    expect(frame).toContain('blue: 17/20');
  });

  test('shows only the request, not yet the tally, while the burst has not fired', () => {
    const engine = buildEngine({
      isResponseRevealed: () => false,
      getStepResult: () => ({
        kind: 'traffic-split',
        request: { method: 'GET', url: 'http://example.com/v1/flights', headers: {} },
        requestCount: 20,
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('Request (× 20)');
    expect(frame).not.toContain('Traffic Split');
  });
});

/**
 * Content-height measurement settles over a few render passes (the footer's own height changes
 * once the scroll indicator appears, which shrinks the viewport, which can tip other values), and
 * Ink's own render scheduling uses a short real timer internally - waiting a fixed number of
 * zero-delay ticks isn't reliable. Polls until the frame stops changing instead of guessing a
 * delay long enough to cover both.
 */
async function settle(stdout, { timeoutMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let previous = stdout.lastFrame();
  // Requires 2 consecutive unchanged readings, not just 1 - a single match can land between two
  // renders that are both part of the same still-converging measurement chain (confirmed: a lone
  // "unchanged" reading was observed right before a frame that then changed again).
  let consecutiveMatches = 0;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
    const current = stdout.lastFrame();
    // undefined means nothing has rendered yet at all - never treat that as "stable".
    if (current !== undefined && current === previous) {
      consecutiveMatches += 1;
      if (consecutiveMatches >= 2) return;
    } else {
      consecutiveMatches = 0;
    }
    previous = current;
  }
  throw new Error(`settle() timed out after ${timeoutMs}ms without the frame stabilizing`);
}

describe('WalkthroughApp scrolling', () => {
  const makeLines = (prefix, count) =>
    Array.from({ length: count }, (_, i) => `${prefix}${i}`).join('\n');

  function buildTallEngine(overrides = {}) {
    return buildEngine({
      walkthrough: {
        screens: [
          {
            title: 'Tall Screen',
            narration: makeLines('LINE', 30),
            steps: [{ label: 'GET /v1/flights' }],
          },
        ],
      },
      ...overrides,
    });
  }

  test('shows a scroll indicator and clips overflowing content to a short terminal', async () => {
    const engine = buildTallEngine();
    const { stdout } = renderWithRows(React.createElement(WalkthroughApp, { engine }), 15);
    await settle(stdout);
    const frame = stdout.lastFrame();

    expect(frame).toContain('more content - scroll with');
    expect(frame).toContain('LINE0');
    expect(frame).not.toContain('LINE29');
    expect(frame).toContain('█'); // the scrollbar's thumb
  });

  test('does not show a scroll indicator or scrollbar when content fits the terminal', async () => {
    const engine = buildEngine();
    const { stdout } = renderWithRows(React.createElement(WalkthroughApp, { engine }), 40);
    await settle(stdout);
    const frame = stdout.lastFrame();

    expect(frame).not.toContain('scroll with');
    expect(frame).not.toContain('█');
  });

  test('the down arrow scrolls content, revealing lines that were previously off-screen', async () => {
    const engine = buildTallEngine();
    const { stdout, stdin } = renderWithRows(React.createElement(WalkthroughApp, { engine }), 15);
    await settle(stdout);
    expect(stdout.lastFrame()).toContain('LINE0');

    for (let i = 0; i < 10; i++) {
      stdin.write('\x1B[B'); // down arrow

      await settle(stdout);
    }

    expect(stdout.lastFrame()).not.toContain('LINE0');
  });

  test('the up arrow never scrolls past the top', async () => {
    const engine = buildTallEngine();
    const { stdout, stdin } = renderWithRows(React.createElement(WalkthroughApp, { engine }), 15);
    await settle(stdout);

    stdin.write('\x1B[A'); // up arrow, already at the top
    await settle(stdout);

    expect(stdout.lastFrame()).toContain('LINE0');
  });

  test('switching to a new screen resets the scroll position to the top', async () => {
    const engine = buildEngine({
      walkthrough: {
        screens: [
          {
            title: 'First',
            narration: makeLines('LINE', 30),
            steps: [{ label: 'GET /v1/flights' }],
          },
          {
            title: 'Second',
            narration: makeLines('OTHER', 30),
            steps: [{ label: 'GET /v1/flights' }],
          },
        ],
      },
    });
    const { stdout, stdin } = renderWithRows(React.createElement(WalkthroughApp, { engine }), 15);
    await settle(stdout);

    for (let i = 0; i < 10; i++) {
      stdin.write('\x1B[B'); // down arrow

      await settle(stdout);
    }
    expect(stdout.lastFrame()).not.toContain('LINE0');

    engine.screenIndex = 1;
    engine.emit('change');
    await settle(stdout);

    expect(stdout.lastFrame()).toContain('OTHER0');
  });
});

describe('WalkthroughApp response panel scrolling', () => {
  const makeLines = (prefix, count) =>
    Array.from({ length: count }, (_, i) => `${prefix}${i}`).join('\n');

  function buildTallResponseEngine(overrides = {}) {
    return buildEngine({
      getStepResult: () => ({
        kind: 'http',
        request: { method: 'GET', url: 'http://example.com/v1/flights', headers: {} },
        status: 200,
        passed: true,
        body: makeLines('RESP', 30),
      }),
      ...overrides,
    });
  }

  test('shows its own scroll indicator and scrollbar, independent of the page, for a tall response body', async () => {
    const engine = buildTallResponseEngine();
    const { stdout } = renderWithRows(React.createElement(WalkthroughApp, { engine }), 40);
    await settle(stdout);
    const frame = stdout.lastFrame();

    expect(frame).toContain('response has more - scroll with w/s');
    expect(frame).toContain('RESP0');
    expect(frame).not.toContain('RESP29');
    expect(frame).toContain('█'); // the response panel's own scrollbar thumb
  });

  test('"s" scrolls the response down, revealing lines that were previously off-screen', async () => {
    const engine = buildTallResponseEngine();
    const { stdout, stdin } = renderWithRows(React.createElement(WalkthroughApp, { engine }), 40);
    await settle(stdout);
    expect(stdout.lastFrame()).toContain('RESP0');

    for (let i = 0; i < 10; i++) {
      stdin.write('s');

      await settle(stdout);
    }

    expect(stdout.lastFrame()).not.toContain('RESP0');
  });

  test('"w" never scrolls the response past the top', async () => {
    const engine = buildTallResponseEngine();
    const { stdout, stdin } = renderWithRows(React.createElement(WalkthroughApp, { engine }), 40);
    await settle(stdout);

    stdin.write('w'); // already at the top
    await settle(stdout);

    expect(stdout.lastFrame()).toContain('RESP0');
  });
});

describe('renderScrollbar', () => {
  test('returns null when nothing overflows', () => {
    expect(renderScrollbar(10, 10, 0, 0)).toBeNull();
  });

  test('returns null when there is no viewport height to measure against', () => {
    expect(renderScrollbar(undefined, 100, 0, 0)).toBeNull();
  });

  test('returns one character per viewport row', () => {
    const bar = renderScrollbar(10, 50, 40, 0);
    expect(bar).toHaveLength(10);
  });

  test('places the thumb at the top when scrolled to the top', () => {
    const bar = renderScrollbar(10, 50, 40, 0);
    expect(bar[0]).toBe('█');
  });

  test('places the thumb at the bottom when scrolled to the max', () => {
    const bar = renderScrollbar(10, 50, 40, 40);
    expect(bar.at(-1)).toBe('█');
  });

  test('sizes the thumb proportionally to the visible fraction of the content', () => {
    // Viewport is half the content height - the thumb should be roughly half the track.
    const bar = renderScrollbar(10, 20, 10, 0);
    const thumbSize = bar.filter(char => char === '█').length;
    expect(thumbSize).toBe(5);
  });

  test('never shrinks the thumb below 1 character even for a tiny visible fraction', () => {
    const bar = renderScrollbar(5, 1000, 995, 0);
    const thumbSize = bar.filter(char => char === '█').length;
    expect(thumbSize).toBe(1);
  });

  test('fills everything but the thumb with the track character', () => {
    const bar = renderScrollbar(10, 50, 40, 0);
    expect(bar.filter(char => char === '│')).toHaveLength(
      bar.length - bar.filter(char => char === '█').length,
    );
  });
});

describe('isHttpSuccess', () => {
  test('is true for 2xx and false for everything else, independent of expectStatus', () => {
    expect(isHttpSuccess(200)).toBe(true);
    expect(isHttpSuccess(201)).toBe(true);
    expect(isHttpSuccess(299)).toBe(true);
    expect(isHttpSuccess(199)).toBe(false);
    expect(isHttpSuccess(300)).toBe(false);
    expect(isHttpSuccess(401)).toBe(false);
    expect(isHttpSuccess(500)).toBe(false);
  });
});

describe('WalkthroughApp new step kind rendering', () => {
  test('renders a git-push result', () => {
    const engine = buildEngine({
      getStepResult: () => ({
        kind: 'git-push',
        filePath: 'usecases/demo/rollout.yaml',
        fieldPath: 'spec.x',
        value: 'v2',
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('Git Push');
    expect(frame).toContain('usecases/demo/rollout.yaml');
    expect(frame).toContain('v2');
  });

  test('renders a wait-for-sync result', () => {
    const engine = buildEngine({
      getStepResult: () => ({ kind: 'wait-for-sync', application: 'demo', synced: true }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('ArgoCD Sync');
    expect(frame).toContain('demo');
    expect(frame).toContain('Synced');
  });

  test('renders a promote result', () => {
    const engine = buildEngine({
      getStepResult: () => ({
        kind: 'promote',
        rollout: 'skygate-canary',
        namespace: 'kgateway-system',
        promoted: true,
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('Promote');
    expect(frame).toContain('skygate-canary');
    expect(frame).toContain('Promoted');
  });

  test('renders a logs result with its match count against the expected minimum', () => {
    const engine = buildEngine({
      getStepResult: () => ({
        kind: 'logs',
        lines: ['uri="/status/503" status=503', 'uri="/status/503" status=503'],
        matchCount: 2,
        expectMinMatches: 4,
        passed: false,
      }),
    });
    const { lastFrame } = render(React.createElement(WalkthroughApp, { engine }));
    const frame = lastFrame();

    expect(frame).toContain('Logs');
    expect(frame).toContain('2 matching lines (expected at least 4)');
    expect(frame).toContain('uri="/status/503"');
  });

  test('renders a plain logs result with no expectation line', () => {
    const engine = buildEngine({
      getStepResult: () => ({
        kind: 'logs',
        lines: ['{"path":"/get"}'],
        matchCount: 1,
        expectMinMatches: undefined,
        passed: true,
      }),
    });
    const frame = render(React.createElement(WalkthroughApp, { engine })).lastFrame();

    expect(frame).toContain('{"path":"/get"}');
    expect(frame).not.toContain('expected at least');
  });
});

describe('WalkthroughApp prompt steps', () => {
  const tick = () => new Promise(resolve => setTimeout(resolve, 10));

  /** A mock engine on a single prompt step, with the same submit/result shape as the real one. */
  function buildPromptEngine(overrides = {}) {
    let result = null;
    const engine = buildEngine({
      walkthrough: {
        screens: [
          {
            title: 'Provide Your API Key',
            narration: 'Paste it.',
            steps: [{ kind: 'prompt', label: 'API key', variableName: 'apiKey', mask: true }],
          },
        ],
      },
      variables: new Map(),
      handleRightCalls: 0,
      getStepResult: () => result,
      submitPromptValue(value) {
        this.variables.set('apiKey', value);
        result = { kind: 'prompt', variableName: 'apiKey', value };
        this.emit('change');
      },
      ...overrides,
    });
    engine.handleRight = async () => {
      engine.handleRightCalls += 1;
    };
    return engine;
  }

  test('typing printable characters shows them in the buffer, masked if step.mask is set', async () => {
    const engine = buildPromptEngine();
    const { stdin, lastFrame } = render(React.createElement(WalkthroughApp, { engine }));

    stdin.write('ab1');
    await tick();

    expect(lastFrame()).toContain('•••');
    expect(lastFrame()).not.toContain('ab1');
  });

  test('typing shows the literal value when the step is not masked', async () => {
    const engine = buildPromptEngine();
    engine.walkthrough.screens[0].steps[0].mask = false;
    const { stdin, lastFrame } = render(React.createElement(WalkthroughApp, { engine }));

    stdin.write('ab1');
    await tick();

    expect(lastFrame()).toContain('ab1');
  });

  test('backspace removes the last typed character', async () => {
    const engine = buildPromptEngine();
    const { stdin, lastFrame } = render(React.createElement(WalkthroughApp, { engine }));

    stdin.write('abc');
    await tick();
    stdin.write('\x7f');
    await tick();

    expect(lastFrame()).toContain('••█');
    expect(lastFrame()).not.toContain('•••');
  });

  test('right-arrow does nothing while the prompt is un-submitted', async () => {
    const engine = buildPromptEngine();
    const { stdin } = render(React.createElement(WalkthroughApp, { engine }));

    stdin.write('abc');
    await tick();
    stdin.write('\x1B[C');
    await tick();

    expect(engine.handleRightCalls).toBe(0);
    expect(engine.getStepResult()).toBeNull();
    expect(engine.variables.size).toBe(0);
  });

  test('Enter submits the typed value and shows it with only the last 4 characters visible', async () => {
    const engine = buildPromptEngine();
    const { stdin, lastFrame } = render(React.createElement(WalkthroughApp, { engine }));

    stdin.write('abcdef123');
    await tick();
    stdin.write('\r');
    await tick();

    expect(engine.variables.get('apiKey')).toBe('abcdef123');
    expect(lastFrame()).toContain('Submitted');
    expect(lastFrame()).toContain('•••••' + 'f123');
    expect(lastFrame()).not.toContain('abcdef123');
  });

  test('a right-arrow after Enter reaches engine.handleRight to advance', async () => {
    const engine = buildPromptEngine();
    const { stdin } = render(React.createElement(WalkthroughApp, { engine }));

    stdin.write('ab1');
    await tick();
    stdin.write('\r');
    await tick();
    stdin.write('\x1B[C');
    await tick();

    expect(engine.handleRightCalls).toBe(1);
  });
});
