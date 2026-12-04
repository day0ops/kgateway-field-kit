import { test, expect, describe } from 'bun:test';
import { spawnSync } from 'child_process';
import yaml from 'js-yaml';
import {
  manifestBlock,
  runnableManifests,
  quoteYamlReferences,
  quoteShellReferences,
} from '../../src/lib/runbook-adapters/manifest.js';

const KNOWN = new Set(['PASSWORD', 'HOST', 'IMAGE']);
// Characters that break naive YAML interpolation.
const AWKWARD = "val:#x y'z";

/** Runs the heredoc body through a real shell, the way `kubectl apply -f -` would receive it. */
function expand(block, env) {
  const [, delimiter, body] = block.match(/<<'?(\w+)'?\n([\s\S]*)\n\1\n```$/);
  const quoted = block.includes(`<<'${delimiter}'`);
  const script = `cat <<${quoted ? `'${delimiter}'` : delimiter}\n${body}\n${delimiter}\n`;
  const result = spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH, ...env } });
  expect(result.status).toBe(0);
  return result.stdout.toString();
}

describe('manifestBlock', () => {
  test('expands only the known variables and keeps every other $ literal', () => {
    const doc = [
      'apiVersion: v1',
      'kind: ConfigMap',
      'metadata:',
      '  name: x',
      'data:',
      '  hash: $2a$10$abc',
      '  cmd: echo `date` \\n ${UNKNOWN} $HOME',
      '  host: ${HOST}',
    ].join('\n');
    const out = expand(manifestBlock(doc, KNOWN), { HOST: 'example.com' });
    expect(out).toContain('hash: $2a$10$abc');
    expect(out).toContain('cmd: echo `date` \\n ${UNKNOWN} $HOME');
    expect(out).toContain('host: "example.com"');
  });

  test('keeps a manifest with no reader variable in a quoted heredoc', () => {
    const block = manifestBlock('kind: Secret\nstringData:\n  a: $HOME ${X}', KNOWN);
    expect(block).toContain("kubectl apply -f - <<'EOF'");
    expect(expand(block, {})).toContain('a: $HOME ${X}');
  });

  test('values with colons, hashes, spaces and quotes stay valid YAML, plain or single-quoted', () => {
    const doc = [
      'apiVersion: v1',
      'kind: Secret',
      'metadata:',
      '  name: x',
      'stringData:',
      "  password: '${PASSWORD}'",
      '  url: https://${HOST}/path',
      '  image: ${IMAGE}',
      '  list:',
      '    - ${HOST}',
      '    - name: ${HOST}',
    ].join('\n');
    const out = expand(manifestBlock(doc, KNOWN), {
      PASSWORD: AWKWARD,
      HOST: AWKWARD,
      IMAGE: AWKWARD,
    });
    const parsed = yaml.load(out);
    expect(parsed.stringData.password).toBe(AWKWARD);
    expect(parsed.stringData.url).toBe(`https://${AWKWARD}/path`);
    expect(parsed.stringData.image).toBe(AWKWARD);
    expect(parsed.stringData.list).toEqual([AWKWARD, { name: AWKWARD }]);
  });

  test('leaves block scalars untouched while still expanding the variable inside them', () => {
    const doc = [
      'kind: ConfigMap',
      'data:',
      '  script: |',
      '    echo ${HOST}: #1',
      '  other: ${HOST}',
    ].join('\n');
    const parsed = yaml.load(expand(manifestBlock(doc, KNOWN), { HOST: AWKWARD }));
    expect(parsed.data.script).toBe(`echo ${AWKWARD}: #1\n`);
    expect(parsed.data.other).toBe(AWKWARD);
  });
});

describe('quoteYamlReferences', () => {
  test('does not touch scalars that reference only unknown variables', () => {
    expect(quoteYamlReferences('a: ${OTHER}', KNOWN)).toBe('a: ${OTHER}');
  });
});

describe('runnableManifests', () => {
  test('rewrites manifest fences and leaves values files and prose alone', () => {
    const md = [
      'text',
      '```yaml',
      'kind: Secret',
      'stringData:',
      '  a: ${PASSWORD}',
      '```',
      '```yaml',
      'grafana:',
      '  enabled: true',
      '```',
      '',
    ].join('\n');
    const out = runnableManifests(md, KNOWN);
    expect(out).toContain('```bash\nkubectl apply -f - <<EOF\nkind: Secret');
    expect(out).toContain('  a: "${PASSWORD}"');
    expect(out).toContain('```yaml\ngrafana:');
  });
});

describe('quoteShellReferences', () => {
  const run = lines => quoteShellReferences(['```bash', ...lines, '```'].join('\n'));

  test('double-quotes bare references, keeping a name= prefix outside the quotes', () => {
    const out = run([
      'kubectl create secret generic s \\',
      '  --from-literal=api-token=${TOKEN} \\',
      '  --version ${VERSION} \\',
      '  --set-string a.b=${PASSWORD} \\',
      '  -f https://x/${V}/y.yaml',
    ]);
    expect(out).toContain('--from-literal="api-token=${TOKEN}"');
    expect(out).toContain('--version "${VERSION}"');
    expect(out).toContain('--set-string a.b="${PASSWORD}"');
    expect(out).toContain('-f "https://x/${V}/y.yaml"');
  });

  test('leaves already quoted words, heredoc bodies, substitutions and escapes alone', () => {
    const lines = [
      'curl -H "Authorization: Bearer ${TOKEN}" -d \'{"a":"${X}"}\' $(echo ${Y})',
      '--set a\\.b=${Z}',
      "kubectl apply -f - <<'EOF'",
      'a: ${HOST}',
      'EOF',
    ];
    expect(run(lines)).toBe(['```bash', ...lines, '```'].join('\n'));
  });

  test('quoted output still expands to the same single argument for a value with spaces', () => {
    const out = run(['printf "%s|" --token=${TOKEN} ${PLAIN}']).replace(/```(bash)?\n?/g, '');
    const result = spawnSync('bash', ['-c', out], {
      env: { PATH: process.env.PATH, TOKEN: 'a b*', PLAIN: 'c d' },
    });
    expect(result.stdout.toString()).toBe('--token=a b*|c d|');
  });
});
