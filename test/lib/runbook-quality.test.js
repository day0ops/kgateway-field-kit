// A runbook is read as rendered markdown, so prose must never be hard-wrapped mid-paragraph in
// the sources (sidecars, walkthrough narration): let each paragraph run long and wrap on screen.
import { test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import yaml from 'js-yaml';
import '../../features/index.js';
import { RunbookBuilder } from '../../src/lib/runbook.js';
import { UseCaseManager } from '../../src/lib/usecases.js';
import { WalkthroughManager } from '../../src/lib/walkthroughs.js';
import { ProfileSchema } from '../../src/lib/profile-schema.js';

const ROOT = join(import.meta.dir, '..', '..');
const BLOCK_START = /^(\s*([-*+]|\d+\.)\s|\||#|>|<|`{3}|-{3,}\s*$|\s{4}|\s*$)/;

test('no shipped use case, walkthrough or addon renders a hard-wrapped prose paragraph', async () => {
  const file = join(ROOT, 'config', 'profiles', 'local-single-cluster.yaml');
  const spec = ProfileSchema.normalize(yaml.load(readFileSync(file, 'utf8')), file);
  const markdown = await new RunbookBuilder({
    title: 'Quality',
    profile: { name: 'local-single-cluster', file },
    addons: spec.addons.map(addon => addon.name),
    usecases: (await UseCaseManager.list(ROOT)).map(u => u.name),
    walkthroughs: (await WalkthroughManager.list(ROOT)).map(w => w.name),
    projectRoot: ROOT,
  }).build();

  const lines = markdown.split('\n');
  let inFence = false;
  const wrapped = [];
  lines.forEach((line, i) => {
    if (line.startsWith('```')) inFence = !inFence;
    else if (!inFence && !BLOCK_START.test(line) && !BLOCK_START.test(lines[i + 1] ?? ''))
      wrapped.push(line);
  });
  expect(wrapped).toEqual([]);
}, 60_000);
