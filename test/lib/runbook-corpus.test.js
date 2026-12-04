// Builds a runbook from every shipped profile, use case and walkthrough, then checks the result
// is something a reader can run and hand to someone else: valid shell, valid YAML after the
// heredocs expand, nothing unresolved, nothing personal, no secrets, no live HTML.
import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import yaml from 'js-yaml';
import '../../features/index.js';
import { RunbookBuilder } from '../../src/lib/runbook.js';
import { HtmlRenderer } from '../../src/lib/runbook-html.js';
import { UseCaseManager } from '../../src/lib/usecases.js';
import { WalkthroughManager } from '../../src/lib/walkthroughs.js';
import { ProfileSchema } from '../../src/lib/profile-schema.js';

const ROOT = join(import.meta.dir, '..', '..');
const PROFILES = [
  'local-single-cluster',
  'enterprise-capabilities-tour',
  'eks-enterprise-kgateway-complete',
];
// Characters that break naive YAML interpolation; the one thing a value must avoid is a double quote.
const AWKWARD = "val:#x y'z";

let infraBase;
let originalInfraBase;
const originalEnv = { ...process.env };
const documents = new Map();

function writeInfraState(base) {
  const dir = join(base, 'eks-single-cluster');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'state.yaml'),
    yaml.dump({
      status: {
        clusters: [
          {
            name: 'demo',
            cluster: 'corpus-private-cluster',
            context: 'corpus-private-context',
            iam: { albControllerRoleArn: 'arn:aws:iam::999988887777:role/corpus-private' },
          },
        ],
      },
    }),
  );
}

async function build(profileName) {
  const file = join(ROOT, 'config', 'profiles', `${profileName}.yaml`);
  const spec = ProfileSchema.normalize(yaml.load(readFileSync(file, 'utf8')), file);
  const useCases = await UseCaseManager.list(ROOT);
  const linked = new Set();
  for (const useCase of useCases) {
    const loaded = await UseCaseManager.load(useCase.file);
    if (loaded.testWith) linked.add(loaded.testWith);
  }
  const walkthroughs = (await WalkthroughManager.list(ROOT)).filter(w => !linked.has(w.name));
  const selection = {
    title: `${profileName} Runbook`,
    profile: { name: profileName, file },
    addons: (spec.addons || []).map(addon => addon.name),
    usecases: useCases.map(u => u.name),
    walkthroughs: walkthroughs.map(w => w.name),
    projectRoot: ROOT,
  };
  const markdown = await new RunbookBuilder(selection).build();
  return { markdown, html: new HtmlRenderer().render(markdown, selection) };
}

beforeAll(async () => {
  infraBase = mkdtempSync(join(tmpdir(), 'kgw-corpus-'));
  writeInfraState(infraBase);
  originalInfraBase = process.env.KGW_FK_OUTPUT_BASE;
  process.env.KGW_FK_OUTPUT_BASE = infraBase;
  for (const name of PROFILES) documents.set(name, await build(name));
}, 120_000);

afterAll(() => {
  if (originalInfraBase === undefined) delete process.env.KGW_FK_OUTPUT_BASE;
  else process.env.KGW_FK_OUTPUT_BASE = originalInfraBase;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  rmSync(infraBase, { recursive: true, force: true });
});

const bashBlocks = markdown =>
  [...markdown.matchAll(/```bash\n([\s\S]*?)\n```/g)].map(match => match[1]);

describe.each(PROFILES)('runbook corpus: %s', name => {
  const doc = () => documents.get(name);

  test('every bash block is valid shell', () => {
    const bad = bashBlocks(doc().markdown).filter(
      block => spawnSync('bash', ['-n'], { input: block, encoding: 'utf8' }).status !== 0,
    );
    expect(bad).toEqual([]);
  });

  test('every manifest is a runnable heredoc that expands to valid YAML', () => {
    expect(doc().markdown).not.toMatch(/^```yaml$/m);
    const failures = [];
    let manifests = 0;
    for (const block of bashBlocks(doc().markdown)) {
      for (const match of block.matchAll(/^kubectl apply -f - <<('?)EOF\1\n([\s\S]*?)\nEOF$/gm)) {
        manifests += 1;
        const assigned = new Set([...block.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map(m => m[1]));
        const names = new Set([...match[2].matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)].map(m => m[1]));
        const env = { PATH: process.env.PATH };
        for (const variable of names) env[variable] = assigned.has(variable) ? 'x' : AWKWARD;
        const delimiter = match[1] ? "'EOF'" : 'EOF';
        const out = spawnSync('bash', ['-c', `cat <<${delimiter}\n${match[2]}\nEOF`], {
          env,
          encoding: 'utf8',
        }).stdout;
        try {
          yaml.loadAll(out);
        } catch (error) {
          failures.push(error.message.split('\n')[0]);
        }
        if (!match[1] && /\$\{[A-Z][A-Z0-9_]*\}/.test(out)) failures.push(`unexpanded: ${out}`);
      }
    }
    expect(manifests).toBeGreaterThan(50);
    expect(failures).toEqual([]);
  });

  test('every variable the guide references is defined by the guide', () => {
    const { markdown } = doc();
    const defined = new Set(
      [
        ...markdown.matchAll(/^\s*(?:#? ?export )?([A-Z][A-Z0-9_]*)=/gm),
        ...markdown.matchAll(/\bread -rs? ([A-Z][A-Z0-9_]*)/g),
      ].map(m => m[1]),
    );
    const referenced = new Set([...markdown.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map(m => m[1]));
    const undefinedVars = [...referenced].filter(variable => !defined.has(variable));
    expect(undefinedVars).toEqual([]);
  });

  test('nothing is left unresolved', () => {
    expect(doc().markdown).not.toMatch(/\{\{\s*(env|infra|vars)\./);
    expect(doc().markdown).not.toContain('<set ');
    expect(doc().markdown).not.toContain('undefined');
  });

  test('no prose line is hard-wrapped mid-sentence', () => {
    const lines = doc().markdown.split('\n');
    const block = /^(\s*([-*+]|\d+\.)\s|\||#|>|<|`{3}|-{3,}\s*$|\s{4}|\s*$)/;
    let inFence = false;
    const wrapped = [];
    lines.forEach((line, i) => {
      if (line.startsWith('```')) inFence = !inFence;
      else if (!inFence && !block.test(line) && i + 1 < lines.length && !block.test(lines[i + 1]))
        wrapped.push(line);
    });
    expect(wrapped).toEqual([]);
  });

  test('contains none of the environment maintainer values or infra details', () => {
    const owned = [];
    const collect = value => {
      if (typeof value === 'string') owned.push(value);
      else if (Array.isArray(value)) value.forEach(collect);
      else if (value && typeof value === 'object') Object.values(value).forEach(collect);
    };
    for (const environment of ['local', 'aws-dev']) {
      const { spec } = yaml.load(
        readFileSync(join(ROOT, 'config', 'environments', `${environment}.yaml`), 'utf8'),
      );
      for (const section of ['acme', 'aws', 'dns', 'domains', 'images', 'gitops', 'security'])
        collect(spec[section]);
    }
    collect(['corpus-private-cluster', 'corpus-private-context', '999988887777']);
    // Values the runbook itself uses as examples are not the maintainer's.
    const generic = new Set(['example.com', 'demo', 'main', 'usecases', 'cloudflare', 'route53']);
    const leaked = owned.filter(
      value => value.length > 3 && !generic.has(value) && doc().markdown.includes(value),
    );
    expect(leaked).toEqual([]);
  });

  test('the HTML contains no live script or element from the content', () => {
    const body = doc().html.slice(doc().html.indexOf('<main'), doc().html.indexOf('</main>'));
    expect(body).not.toMatch(/<script\b/i);
    expect(body).not.toContain('<img');
    expect(body).not.toMatch(/<hr>\s*$/);
  });
});

describe('runbook corpus: secrets', () => {
  test('a credential set in the environment never reaches the markdown or HTML', async () => {
    const markdown = documents.get('local-single-cluster').markdown;
    const credentials = [
      ...new Set(
        [...markdown.matchAll(/^\| `([A-Z][A-Z0-9_]*)` \| Yes \|/gm)].map(match => match[1]),
      ),
    ];
    expect(credentials.length).toBeGreaterThan(8);
    for (const variable of credentials) process.env[variable] = `CANARY_${variable}`;

    const { markdown: rebuilt, html } = await build('local-single-cluster');
    expect(rebuilt).not.toContain('CANARY_');
    expect(html).not.toContain('CANARY_');
  }, 60_000);
});
