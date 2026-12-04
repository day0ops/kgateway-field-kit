import { test, expect, describe } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProfileManager } from '../../src/lib/profiles.js';

describe('ProfileManager.list', () => {
  test('lists profiles found under <root>/config/profiles with their descriptions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-profiles-test-'));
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
      expect(profiles.map(p => p.name)).toEqual(['local']);
      expect(profiles[0].description).toBe('Local BYO cluster install');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('returns an empty array when the directory does not exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-profiles-empty-'));
    try {
      expect(await ProfileManager.list(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ProfileManager.load', () => {
  test('loads a profile with no environment binding as-is', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-profiles-load-'));
    const filePath = join(root, 'standalone.yaml');
    writeFileSync(
      filePath,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Profile',
        'metadata:',
        '  name: standalone',
        'spec:',
        '  kgateway:',
        '    version: "2.3.8"',
        '',
      ].join('\n'),
    );

    try {
      const profile = await ProfileManager.load(filePath);
      expect(profile.kgateway.version).toBe('2.3.8');
      expect(profile.helmValues).toEqual({});
      expect(profile.infra).toBe(null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
