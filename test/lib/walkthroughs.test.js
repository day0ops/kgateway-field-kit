import { test, expect, describe } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { WalkthroughManager } from '../../src/lib/walkthroughs.js';

describe('WalkthroughManager.list', () => {
  test('lists walkthroughs found under <root>/config/walkthroughs with their descriptions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-walkthroughs-test-'));
    const dir = join(root, 'config', 'walkthroughs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'demo.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        '  description: A demo walkthrough',
        'spec: { screens: [{ name: one }] }',
        '',
      ].join('\n'),
    );

    try {
      const walkthroughs = await WalkthroughManager.list(root);
      expect(walkthroughs.map(w => w.name)).toEqual(['demo']);
      expect(walkthroughs[0].description).toBe('A demo walkthrough');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('returns an empty array when the directory does not exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-walkthroughs-empty-'));
    try {
      expect(await WalkthroughManager.list(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('WalkthroughManager.load', () => {
  test('loads a walkthrough with no environment binding as-is, defaulting optional fields', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-walkthroughs-load-'));
    const filePath = join(root, 'standalone.yaml');
    writeFileSync(
      filePath,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: standalone',
        'spec:',
        '  screens:',
        '    - name: one',
        '',
      ].join('\n'),
    );

    try {
      const walkthrough = await WalkthroughManager.load(filePath);
      expect(walkthrough.screens).toEqual([{ name: 'one' }]);
      expect(walkthrough.credentials).toEqual({});
      expect(walkthrough.preProvision).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('resolves environment templates when spec.environment is set', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-walkthroughs-env-'));
    const envDir = join(root, 'config', 'environments');
    mkdirSync(envDir, { recursive: true });
    writeFileSync(
      join(envDir, 'test-env.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Environment',
        'metadata:',
        '  name: test-env',
        'spec:',
        '  domains:',
        '    app:',
        '      skygate: skygate.example.com',
        '',
      ].join('\n'),
    );
    const filePath = join(root, 'walkthrough.yaml');
    writeFileSync(
      filePath,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: templated',
        'spec:',
        '  environment: test-env',
        '  screens:',
        '    - name: one',
        '      setup:',
        '        - name: routing-basic',
        "          config: { hostname: '{{env.domains.app.skygate}}' }",
        '',
      ].join('\n'),
    );

    const { EnvironmentManager } = await import('../../src/lib/environment.js');
    const originalDir = EnvironmentManager.ENVIRONMENTS_DIR;
    EnvironmentManager.ENVIRONMENTS_DIR = envDir;

    try {
      const walkthrough = await WalkthroughManager.load(filePath);
      expect(walkthrough.screens[0].setup[0].config.hostname).toBe('skygate.example.com');
    } finally {
      EnvironmentManager.ENVIRONMENTS_DIR = originalDir;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
