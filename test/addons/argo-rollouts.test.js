import { test, expect, describe } from 'bun:test';
import { ArgoRolloutsFeature } from '../../addons/argo-rollouts/index.js';

describe('ArgoRolloutsFeature.gatewayApiPluginLocation', () => {
  test('defaults to v0.17.0', () => {
    const feature = new ArgoRolloutsFeature('argo-rollouts', {});
    expect(feature.gatewayApiPluginLocation).toBe(
      'https://github.com/argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi/releases/download/v0.17.0/gatewayapi-plugin-linux-amd64',
    );
  });

  test('config.gatewayApiPluginVersion overrides the default', () => {
    const feature = new ArgoRolloutsFeature('argo-rollouts', {
      gatewayApiPluginVersion: 'v0.18.0',
    });
    expect(feature.gatewayApiPluginLocation).toBe(
      'https://github.com/argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi/releases/download/v0.18.0/gatewayapi-plugin-linux-amd64',
    );
  });
});

describe('ArgoRolloutsFeature.deploy', () => {
  test("configures the Gateway API traffic-routing plugin via the chart's own values, not a competing ConfigMap", async () => {
    const feature = new ArgoRolloutsFeature('argo-rollouts', {});
    const calls = [];
    const { KubernetesHelper, CommandRunner } = await import('../../src/lib/common.js');
    const originalHelm = KubernetesHelper.helm;
    const originalWait = KubernetesHelper.waitForDeployment;
    const originalRun = CommandRunner.run;
    KubernetesHelper.helm = async args => calls.push(args);
    KubernetesHelper.waitForDeployment = async () => {};
    CommandRunner.run = async () => ({ stdout: '', exitCode: 0 });

    try {
      await feature.deploy();
      const helmArgs = calls[0];
      expect(helmArgs).toEqual([
        'upgrade',
        '-i',
        'argo-rollouts',
        'argo/argo-rollouts',
        '-n',
        'argo-rollouts',
        '--version',
        '2.43.0',
        '--create-namespace',
        '--wait',
        '--timeout',
        '5m',
        '--set-json',
        'controller.trafficRouterPlugins=[{"name":"argoproj-labs/gatewayAPI","location":"https://github.com/argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi/releases/download/v0.17.0/gatewayapi-plugin-linux-amd64"}]',
      ]);
    } finally {
      KubernetesHelper.helm = originalHelm;
      KubernetesHelper.waitForDeployment = originalWait;
      CommandRunner.run = originalRun;
    }
  });

  test('respects a custom namespace, chart version, and plugin version', async () => {
    const feature = new ArgoRolloutsFeature('argo-rollouts', {
      namespace: 'custom-ns',
      version: '2.44.0',
      gatewayApiPluginVersion: 'v0.18.0',
    });
    const calls = [];
    const { KubernetesHelper, CommandRunner } = await import('../../src/lib/common.js');
    const originalHelm = KubernetesHelper.helm;
    const originalWait = KubernetesHelper.waitForDeployment;
    const originalRun = CommandRunner.run;
    KubernetesHelper.helm = async args => calls.push(args);
    KubernetesHelper.waitForDeployment = async () => {};
    CommandRunner.run = async () => ({ stdout: '', exitCode: 0 });

    try {
      await feature.deploy();
      expect(calls[0]).toContain('custom-ns');
      expect(calls[0]).toContain('2.44.0');
      expect(calls[0].at(-1)).toContain('v0.18.0');
    } finally {
      KubernetesHelper.helm = originalHelm;
      KubernetesHelper.waitForDeployment = originalWait;
      CommandRunner.run = originalRun;
    }
  });
});

describe('ArgoRolloutsFeature.cleanup', () => {
  test('uninstalls the Helm release - the chart-owned ConfigMap is removed with it', async () => {
    const feature = new ArgoRolloutsFeature('argo-rollouts', {});
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalHelm = KubernetesHelper.helm;
    const calls = [];
    KubernetesHelper.helm = async (args, options) => calls.push({ args, options });

    try {
      await feature.cleanup();
      expect(calls).toEqual([
        {
          args: ['uninstall', 'argo-rollouts', '-n', 'argo-rollouts'],
          options: { ignoreError: true },
        },
      ]);
    } finally {
      KubernetesHelper.helm = originalHelm;
    }
  });
});
