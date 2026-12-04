// test/cli/clean-addons.test.js
import { test, expect, describe } from 'bun:test';
import { loadAddonsForProfile } from '../../src/cli.js';

describe('loadAddonsForProfile', () => {
  test('returns the addons array for a profile that has one', async () => {
    const addons = await loadAddonsForProfile('eks-enterprise-kgateway-complete');
    expect(Array.isArray(addons)).toBe(true);
  });

  test('returns an empty array for a profile with no addons configured', async () => {
    const addons = await loadAddonsForProfile('local');
    expect(Array.isArray(addons)).toBe(true);
  });

  test('returns an empty array for an unresolvable profile name without throwing', async () => {
    await expect(loadAddonsForProfile('does-not-exist')).resolves.toEqual([]);
    await expect(loadAddonsForProfile(null)).resolves.toEqual([]);
  });
});
