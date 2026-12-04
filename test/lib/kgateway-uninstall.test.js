// test/lib/kgateway-uninstall.test.js
import { test, expect, describe, afterEach } from 'bun:test';
import { KgatewayManager } from '../../src/lib/kgateway.js';
import { CommandRunner } from '../../src/lib/common.js';

describe('KgatewayManager.uninstall', () => {
  let originalRun;

  afterEach(() => {
    CommandRunner.run = originalRun;
  });

  function stubCommandRunner(calls) {
    originalRun = CommandRunner.run;
    CommandRunner.run = async (command, args = []) => {
      calls.push([command, args]);
      if (command === 'helm' && args.includes('list')) return { exitCode: 0, stdout: '[]' };
      return { exitCode: 0, stdout: '' };
    };
  }

  test('removes the GatewayClass-scoped ext-auth/ext-cache/rate-limiter/waf-server workloads, which the controller provisions outside Helm and without ownerReferences', async () => {
    const calls = [];
    stubCommandRunner(calls);

    await KgatewayManager.uninstall({});

    const extensionCleanup = calls.find(
      ([command, args]) =>
        command === 'kubectl' && args.includes('deployment,service,serviceaccount,secret'),
    );
    expect(extensionCleanup).toBeDefined();
    expect(extensionCleanup[1]).toEqual([
      'delete',
      'deployment,service,serviceaccount,secret',
      '-n',
      'kgateway-system',
      '-l',
      'gateway.solo.io/gatewayclass=enterprise-kgateway',
      '--ignore-not-found=true',
    ]);
  });

  test("uses the profile's gatewayClassName instead of the default when given", async () => {
    const calls = [];
    stubCommandRunner(calls);

    await KgatewayManager.uninstall({
      profile: { gateway: { gatewayClassName: 'custom-gw-class' } },
    });

    const extensionCleanup = calls.find(
      ([command, args]) =>
        command === 'kubectl' && args.includes('deployment,service,serviceaccount,secret'),
    );
    expect(extensionCleanup[1]).toContain('gateway.solo.io/gatewayclass=custom-gw-class');
  });
});
