import { test, expect, describe } from 'bun:test';
import { CommandRunner, KubernetesHelper } from '../../src/lib/common.js';

describe('KubernetesHelper.createSecretFromLiteral', () => {
  test('runs an idempotent create-secret-then-apply sequence', async () => {
    const calls = [];
    const originalRun = CommandRunner.run;
    CommandRunner.run = async (command, args, options) => {
      calls.push({ command, args, options });
      return { stdout: 'apiVersion: v1\nkind: Secret\n', exitCode: 0 };
    };
    try {
      await KubernetesHelper.createSecretFromLiteral(
        'cert-manager',
        'my-secret',
        'api-token',
        'super-secret-value',
      );
    } finally {
      CommandRunner.run = originalRun;
    }

    expect(calls.length).toBe(2);
    expect(calls[0].args).toEqual([
      'create',
      'secret',
      'generic',
      'my-secret',
      '--from-literal=api-token=super-secret-value',
      '-n',
      'cert-manager',
      '--dry-run=client',
      '-o',
      'yaml',
    ]);
    expect(calls[1].args).toEqual(['apply', '-f', '-']);
    expect(calls[1].options.input).toContain('kind: Secret');
  });
});
