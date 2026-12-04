import { test, expect, describe } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { EnvironmentManager } from '../../src/lib/environment.js';

function sampleEnv(spec = {}) {
  return {
    apiVersion: 'kgateway.demo/v1',
    kind: 'Environment',
    metadata: { name: 'aws-dev' },
    spec: { domains: { core: { kgateway: 'kgw.aws-dev.example.com' } }, ...spec },
  };
}

describe('EnvironmentManager.validate', () => {
  test('a well-formed environment passes', () => {
    expect(() => EnvironmentManager.validate(sampleEnv(), 'aws-dev')).not.toThrow();
  });

  test('wrong apiVersion throws', () => {
    const env = sampleEnv();
    env.apiVersion = 'wrong/v1';
    expect(() => EnvironmentManager.validate(env, 'aws-dev')).toThrow(/apiVersion/);
  });

  test('missing spec.domains throws', () => {
    const env = sampleEnv();
    delete env.spec.domains;
    expect(() => EnvironmentManager.validate(env, 'aws-dev')).toThrow(/domains/);
  });

  test('dns block with an invalid provider throws', () => {
    const env = sampleEnv({
      dns: { provider: 'bogus', parentZone: { domain: 'x.com' }, childZone: 'dev' },
    });
    expect(() => EnvironmentManager.validate(env, 'aws-dev')).toThrow(/invalid DNS provider/);
  });

  test('a well-formed dns block passes', () => {
    const env = sampleEnv({
      dns: {
        provider: 'route53',
        parentZone: { domain: 'x.com', hostedZoneId: 'Z1' },
        childZone: 'dev',
      },
    });
    expect(() => EnvironmentManager.validate(env, 'aws-dev')).not.toThrow();
  });
});

describe('EnvironmentManager.resolveTemplate', () => {
  test('resolves a sole-placeholder template to the raw value', () => {
    expect(EnvironmentManager.resolveTemplate('{{env.domains.core.kgateway}}', sampleEnv())).toBe(
      'kgw.aws-dev.example.com',
    );
  });

  test('resolves a placeholder embedded in a larger string', () => {
    const result = EnvironmentManager.resolveTemplate(
      'https://{{env.domains.core.kgateway}}/',
      sampleEnv(),
    );
    expect(result).toBe('https://kgw.aws-dev.example.com/');
  });

  test('a sole placeholder resolving to an object returns the object itself', () => {
    const env = sampleEnv({ addons: { telemetry: { version: '1.2.3' } } });
    const result = EnvironmentManager.resolveTemplate('{{env.addons.telemetry}}', env);
    expect(result).toEqual({ version: '1.2.3' });
  });

  test('throws when the referenced env path does not exist', () => {
    expect(() =>
      EnvironmentManager.resolveTemplate('{{env.does.not.exist}}', sampleEnv()),
    ).toThrow();
  });

  test('resolves {{infra.*}} tokens against the given infra state', () => {
    const infraState = {
      status: { clusters: [{ name: 'demo', network: { natGatewayIp: '1.2.3.4' } }] },
    };
    const result = EnvironmentManager.resolveTemplate(
      '{{infra.clusters.demo.network.natGatewayIp}}',
      sampleEnv(),
      infraState,
    );
    expect(result).toBe('1.2.3.4');
  });
});

describe('EnvironmentManager.resolveAllTemplates', () => {
  test('recursively resolves templates nested in objects and arrays', () => {
    const env = sampleEnv({ security: { vpnSourceRanges: ['10.0.0.0/8'] } });
    const input = {
      hostname: '{{env.domains.core.kgateway}}',
      sourceRanges: ['{{env.security.vpnSourceRanges}}', '192.168.1.0/24'],
    };
    const result = EnvironmentManager.resolveAllTemplates(input, env);
    expect(result.hostname).toBe('kgw.aws-dev.example.com');
    expect(result.sourceRanges).toEqual([['10.0.0.0/8'], '192.168.1.0/24']);
  });
});

describe('EnvironmentManager.list', () => {
  test('lists environments found under <root>/config/environments', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-env-test-'));
    const envDir = join(root, 'config', 'environments');
    mkdirSync(envDir, { recursive: true });
    writeFileSync(
      join(envDir, 'test-env.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Environment',
        'metadata:',
        '  name: test-env',
        '  description: A test environment',
        'spec:',
        '  domains:',
        '    core:',
        '      kgateway: kgw.test.example.com',
        '',
      ].join('\n'),
    );

    try {
      const list = await EnvironmentManager.list(root);
      expect(list.some(e => e.name === 'test-env' && e.description === 'A test environment')).toBe(
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('returns an empty array when the directory does not exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-env-empty-'));
    try {
      expect(await EnvironmentManager.list(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
