import { test, expect, describe, mock } from 'bun:test';
import * as ink from 'ink';
import { cleanWalkthrough, runWalkthrough } from '../../src/lib/walkthrough-runner.js';
import { WalkthroughManager } from '../../src/lib/walkthroughs.js';
import { FeatureManager } from '../../src/lib/feature.js';
import { KgatewayManager } from '../../src/lib/kgateway.js';
import { ProfileManager } from '../../src/lib/profiles.js';

describe('cleanWalkthrough', () => {
  test("cleans up screens' setup features before preProvision, in LIFO order", async () => {
    const walkthrough = {
      preProvision: [{ name: 'p1' }, { name: 'p2' }],
      screens: [{ setup: [{ name: 's1' }, { name: 's2' }] }, { setup: [{ name: 's3' }] }],
    };

    const originalList = WalkthroughManager.list;
    const originalLoad = WalkthroughManager.load;
    const originalCleanup = FeatureManager.cleanup;

    const cleanedUp = [];
    WalkthroughManager.list = async () => [{ name: 'demo', file: 'demo.yaml' }];
    WalkthroughManager.load = async () => walkthrough;
    FeatureManager.cleanup = async name => cleanedUp.push(name);

    try {
      await cleanWalkthrough('demo');
      // Deployed order is p1, p2, s1, s2, s3 (preProvision, then screens' setup).
      // LIFO cleanup must reverse that: screens' setup first, preProvision last.
      expect(cleanedUp).toEqual(['s3', 's2', 's1', 'p2', 'p1']);
    } finally {
      WalkthroughManager.list = originalList;
      WalkthroughManager.load = originalLoad;
      FeatureManager.cleanup = originalCleanup;
    }
  });
});

describe('runWalkthrough', () => {
  test('deploys every pre-provisioned feature, in order, before rendering the TUI', async () => {
    const walkthrough = {
      preProvision: [{ name: 'p1' }, { name: 'p2' }],
      screens: [],
      credentials: {},
    };

    const originalList = WalkthroughManager.list;
    const originalLoad = WalkthroughManager.load;
    const originalDeploy = FeatureManager.deploy;
    const originalGetInstalledProfile = KgatewayManager.getInstalledProfile;
    const originalRender = ink.render;

    const calls = [];
    WalkthroughManager.list = async () => [{ name: 'demo', file: 'demo.yaml' }];
    WalkthroughManager.load = async () => walkthrough;
    FeatureManager.deploy = async name => calls.push(name);
    // No profile recorded - resolveInstalledKgatewayVersion() must not reach a real cluster.
    KgatewayManager.getInstalledProfile = async () => null;
    // Stub ink's render so this test never actually paints the TUI or hangs on waitUntilExit.
    mock.module('ink', () => ({ render: () => ({ waitUntilExit: async () => {} }) }));

    try {
      await runWalkthrough('demo');
      expect(calls).toEqual(['p1', 'p2']);
    } finally {
      WalkthroughManager.list = originalList;
      WalkthroughManager.load = originalLoad;
      FeatureManager.deploy = originalDeploy;
      KgatewayManager.getInstalledProfile = originalGetInstalledProfile;
      mock.module('ink', () => ({ render: originalRender }));
    }
  });

  test("resolves the installed profile's kgateway version and passes it to the TUI", async () => {
    const walkthrough = { preProvision: [], screens: [], credentials: {} };

    const originalList = WalkthroughManager.list;
    const originalLoad = WalkthroughManager.load;
    const originalGetInstalledProfile = KgatewayManager.getInstalledProfile;
    const originalProfileList = ProfileManager.list;
    const originalProfileLoad = ProfileManager.load;
    const originalRender = ink.render;

    let renderedElement = null;
    WalkthroughManager.list = async () => [{ name: 'demo', file: 'demo.yaml' }];
    WalkthroughManager.load = async () => walkthrough;
    KgatewayManager.getInstalledProfile = async () => 'local-single-cluster';
    ProfileManager.list = async () => [{ name: 'local-single-cluster', file: 'profile.yaml' }];
    ProfileManager.load = async () => ({ kgateway: { version: '2.4.0' } });
    mock.module('ink', () => ({
      render: element => {
        renderedElement = element;
        return { waitUntilExit: async () => {} };
      },
    }));

    try {
      await runWalkthrough('demo');
      expect(renderedElement.props.kgatewayVersion).toBe('2.4.0');
    } finally {
      WalkthroughManager.list = originalList;
      WalkthroughManager.load = originalLoad;
      KgatewayManager.getInstalledProfile = originalGetInstalledProfile;
      ProfileManager.list = originalProfileList;
      ProfileManager.load = originalProfileLoad;
      mock.module('ink', () => ({ render: originalRender }));
    }
  });

  test('omits the kgateway version when no profile is recorded for the current install', async () => {
    const walkthrough = { preProvision: [], screens: [], credentials: {} };

    const originalList = WalkthroughManager.list;
    const originalLoad = WalkthroughManager.load;
    const originalGetInstalledProfile = KgatewayManager.getInstalledProfile;
    const originalRender = ink.render;

    let renderedElement = null;
    WalkthroughManager.list = async () => [{ name: 'demo', file: 'demo.yaml' }];
    WalkthroughManager.load = async () => walkthrough;
    KgatewayManager.getInstalledProfile = async () => null;
    mock.module('ink', () => ({
      render: element => {
        renderedElement = element;
        return { waitUntilExit: async () => {} };
      },
    }));

    try {
      await runWalkthrough('demo');
      expect(renderedElement.props.kgatewayVersion).toBeNull();
    } finally {
      WalkthroughManager.list = originalList;
      WalkthroughManager.load = originalLoad;
      KgatewayManager.getInstalledProfile = originalGetInstalledProfile;
      mock.module('ink', () => ({ render: originalRender }));
    }
  });

  test('prints the full stack and rethrows when the ink TUI crashes', async () => {
    const walkthrough = { preProvision: [], screens: [], credentials: {} };

    const originalList = WalkthroughManager.list;
    const originalLoad = WalkthroughManager.load;
    const originalGetInstalledProfile = KgatewayManager.getInstalledProfile;
    const originalRender = ink.render;
    const originalConsoleError = console.error;

    const crash = new Error('Raw mode is not supported on the current process.stdin');
    const loggedErrors = [];
    WalkthroughManager.list = async () => [{ name: 'demo', file: 'demo.yaml' }];
    WalkthroughManager.load = async () => walkthrough;
    KgatewayManager.getInstalledProfile = async () => null;
    mock.module('ink', () => ({
      render: () => ({
        waitUntilExit: async () => {
          throw crash;
        },
      }),
    }));
    console.error = message => loggedErrors.push(message);

    try {
      await expect(runWalkthrough('demo')).rejects.toThrow(crash);
      expect(loggedErrors).toHaveLength(1);
      expect(loggedErrors[0]).toContain('Raw mode is not supported');
    } finally {
      WalkthroughManager.list = originalList;
      WalkthroughManager.load = originalLoad;
      KgatewayManager.getInstalledProfile = originalGetInstalledProfile;
      mock.module('ink', () => ({ render: originalRender }));
      console.error = originalConsoleError;
    }
  });
});
