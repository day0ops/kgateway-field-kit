import { test, expect, describe } from 'bun:test';
import { formatUseCaseList } from '../../src/cli.js';

describe('formatUseCaseList', () => {
  test('renders one line per use case with its description', () => {
    const output = formatUseCaseList([
      { name: 'routing-canary', description: 'Weighted traffic split' },
      { name: 'auth-jwt', description: '' },
    ]);
    expect(output).toContain('routing-canary');
    expect(output).toContain('Weighted traffic split');
    expect(output).toContain('auth-jwt');
  });

  test('renders a helpful message when no use cases are defined', () => {
    expect(formatUseCaseList([])).toContain('No use cases found');
  });
});
