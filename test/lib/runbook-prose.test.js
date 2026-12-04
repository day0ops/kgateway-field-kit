import { test, expect, describe } from 'bun:test';
import { codifyDocument } from '../../src/lib/runbook-adapters/prose.js';

describe('codifyDocument', () => {
  test('wraps env vars, URLs and paths in prose and leaves code, headings, tables and labels alone', () => {
    const md = [
      '## Heading with ${A_VAR}',
      'Install CRDs (${GATEWAY_API_VERSION}) from https://example.com/x.yaml into config/x.yaml.',
      'Already `${CODED}` stays.',
      '| ${IN_TABLE} | x |',
      '**Label q=<script>**',
      '```bash',
      'echo ${IN_FENCE}',
      '```',
    ].join('\n');
    expect(codifyDocument(md).split('\n')).toEqual([
      '## Heading with ${A_VAR}',
      'Install CRDs (`${GATEWAY_API_VERSION}`) from `https://example.com/x.yaml` into `config/x.yaml`.',
      'Already `${CODED}` stays.',
      '| ${IN_TABLE} | x |',
      '**Label q=<script>**',
      '```bash',
      'echo ${IN_FENCE}',
      '```',
    ]);
  });
});
