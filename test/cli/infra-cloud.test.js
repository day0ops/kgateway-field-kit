// test/cli/infra-cloud.test.js
import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { formatInfraList, formatProfileList } from '../../src/cli.js';
import { InfraManager } from '../../src/lib/infra-manager.js';
import { ProfileManager } from '../../src/lib/profiles.js';

let tmpRoot;
let infraDir;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'kgw-infra-cloud-cli-'));
  process.env.KGW_FK_OUTPUT_BASE = join(tmpRoot, '._output', 'infra');
  infraDir = mkdtempSync(join(tmpdir(), 'kgw-infra-dir-cli-'));
  process.env.KGW_FK_INFRA_DIR = infraDir;

  writeFileSync(
    join(infraDir, 'demo.yaml'),
    [
      'apiVersion: kgateway.demo/v1',
      'kind: InfraProfile',
      'metadata:',
      '  name: demo',
      'spec:',
      '  provider: eks',
      '  clusters:',
      '    - name: demo',
      '      role: management',
      '',
    ].join('\n'),
  );
});

afterEach(() => {
  delete process.env.KGW_FK_OUTPUT_BASE;
  delete process.env.KGW_FK_INFRA_DIR;
  rmSync(tmpRoot, { recursive: true, force: true });
  rmSync(infraDir, { recursive: true, force: true });
});

describe('formatInfraList', () => {
  test('renders one line per infra profile with provider and phase', async () => {
    const profiles = await InfraManager.list();
    const output = formatInfraList(profiles);
    expect(output).toContain('demo');
    expect(output).toContain('eks');
    expect(output).toContain('pending');
  });

  test('renders a helpful message when no infra profiles are defined', () => {
    expect(formatInfraList([])).toContain('No infra profiles found');
  });
});

describe('formatProfileList', () => {
  test('renders one line per profile with its description', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-profiles-cli-'));
    const dir = join(root, 'config', 'profiles');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'local.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Profile',
        'metadata:',
        '  name: local',
        '  description: Local BYO cluster install',
        'spec: {}',
        '',
      ].join('\n'),
    );

    try {
      const profiles = await ProfileManager.list(root);
      const output = formatProfileList(profiles);
      expect(output).toContain('local');
      expect(output).toContain('Local BYO cluster install');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
