import { test, expect, describe } from 'bun:test';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import { FeatureManager } from '../../src/lib/feature.js';
import { GitOpsRepo } from '../../src/lib/gitops-repo.js';
import { featureEnvVarsFor } from '../../src/lib/runbook-adapters/feature-render.js';
import '../../features/index.js';

const ROOT = join(import.meta.dir, '..', '..');

// Variables read by a feature or addon that are not credentials the runbook reader supplies.
const NOT_RUNBOOK_VARS = new Set(['KGATEWAY_NAMESPACE']);

describe('runbook env var declarations', () => {
  test('every process.env variable a feature or addon reads is declared as a quoted name beside it', () => {
    const undeclared = [];
    for (const dir of ['features', 'addons']) {
      for (const name of readdirSync(join(ROOT, dir))) {
        const index = join(ROOT, dir, name, 'index.js');
        if (!existsSync(index)) continue;
        const declared = ['index.js', 'runbook.js']
          .map(file => join(ROOT, dir, name, file))
          .filter(existsSync)
          .map(file => readFileSync(file, 'utf8'))
          .join('\n');
        const read = readFileSync(index, 'utf8').matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g);
        for (const [, variable] of read) {
          if (NOT_RUNBOOK_VARS.has(variable)) continue;
          if (!declared.includes(`'${variable}'`)) undeclared.push(`${dir}/${name}: ${variable}`);
        }
      }
    }
    expect(undeclared).toEqual([]);
  });

  test('GitOpsRepo declares every variable it reads', () => {
    const source = readFileSync(join(ROOT, 'src', 'lib', 'gitops-repo.js'), 'utf8');
    const read = [...source.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)].map(m => m[1]);
    const declared = GitOpsRepo.envVars().map(v => v.name);
    expect([...new Set(read)].sort()).toEqual([...declared].sort());
  });

  test.each(['gitops-sync', 'progressive-delivery'])(
    'the generic-dry-run feature %s contributes GITHUB_TOKEN to the runbook',
    async name => {
      expect(FeatureManager.envVars(name, {}).map(v => v.name)).toContain('GITHUB_TOKEN');
      const vars = await featureEnvVarsFor(name, {}, ROOT);
      expect(vars.find(v => v.name === 'GITHUB_TOKEN')?.required).toBe(true);
      expect(vars.find(v => v.name === 'KGW_FK_GITOPS_DIR')?.required).toBe(false);
    },
  );

  test('a feature that declares nothing contributes nothing', () => {
    expect(FeatureManager.envVars('routing-basic', {})).toEqual([]);
    expect(FeatureManager.envVars('not-registered', {})).toEqual([]);
  });
});
