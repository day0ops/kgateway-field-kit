import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { renderFeatureOrSidecar } from '../../src/lib/runbook-adapters/feature-render.js';

class FakeFeature extends Feature {
  async deploy() {
    await this.applyResource({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: this.config.instanceName || 'fake' },
    });
  }

  async cleanup() {}
}

let originalFeatures;
beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.register('fake-feature', FakeFeature);
});
afterEach(() => {
  FeatureManager.features = originalFeatures;
});

describe('renderFeatureOrSidecar', () => {
  test('renders via generic dry-run when no sidecar exists on disk', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-feature-render-'));
    try {
      const md = await renderFeatureOrSidecar('fake-feature', { instanceName: 'one' }, root);
      expect(md).toContain('kind: ConfigMap');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('renders via the features/<name>/runbook.js sidecar when one exists, never touching FeatureManager', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-feature-render-sidecar-'));
    const dir = join(root, 'features', 'fake-feature');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'runbook.js'),
      'export function generate(cfg) { return `sidecar output for ${cfg.realm}`; }\n',
    );
    try {
      const md = await renderFeatureOrSidecar('fake-feature', { realm: 'kgateway-demo' }, root);
      expect(md).toBe('sidecar output for kgateway-demo');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('checks addons/<name>/runbook.js when no features/<name>/runbook.js exists', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-feature-render-addon-sidecar-'));
    const dir = join(root, 'addons', 'fake-addon');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'runbook.js'),
      'export function generate(cfg) { return `addon sidecar for ${cfg.namespace}`; }\n',
    );
    try {
      const md = await renderFeatureOrSidecar('fake-addon', { namespace: 'demo' }, root);
      expect(md).toBe('addon sidecar for demo');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('handles async generate() from sidecar correctly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kgw-feature-render-async-sidecar-'));
    const dir = join(root, 'addons', 'async-addon');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'runbook.js'),
      'export async function generate(cfg) { return `async sidecar output for ${cfg.realm}`; }\n',
    );
    try {
      const md = await renderFeatureOrSidecar('async-addon', { realm: 'test-realm' }, root);
      expect(md).toBe('async sidecar output for test-realm');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
