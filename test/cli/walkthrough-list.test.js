import { test, expect, describe } from 'bun:test';
import { formatWalkthroughList } from '../../src/cli.js';

describe('formatWalkthroughList', () => {
  test('formats one line per walkthrough with its description', () => {
    const output = formatWalkthroughList([
      { name: 'progressive-hardening', description: 'HTTP to TLS to AuthN to AuthZ to canary' },
    ]);
    expect(output).toContain('Walkthroughs:');
    expect(output).toContain('progressive-hardening');
    expect(output).toContain('HTTP to TLS to AuthN to AuthZ to canary');
  });

  test('reports when there are none', () => {
    expect(formatWalkthroughList([])).toBe('No walkthroughs found in config/walkthroughs/');
  });
});
