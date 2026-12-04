// test/lib/prompts.test.js
import { test, expect, describe } from 'bun:test';
import inquirer from 'inquirer';
import { Prompts } from '../../src/lib/prompts.js';

describe('Prompts (non-TTY fallback)', () => {
  test('select returns the matching default value without prompting', async () => {
    const value = await Prompts.select(
      'Pick one',
      [
        { name: 'A', value: 'a' },
        { name: 'B', value: 'b' },
      ],
      'b',
    );
    expect(value).toBe('b');
  });

  test('select falls back to the first choice when no default matches', async () => {
    const value = await Prompts.select('Pick one', [
      { name: 'A', value: 'a' },
      { name: 'B', value: 'b' },
    ]);
    expect(value).toBe('a');
  });

  test('confirm returns the given default', async () => {
    expect(await Prompts.confirm('Proceed?', true)).toBe(true);
    expect(await Prompts.confirm('Proceed?', false)).toBe(false);
  });

  test('input returns the given default', async () => {
    expect(await Prompts.input('Name?', 'fallback')).toBe('fallback');
  });
});

describe('Prompts.select (interactive, TTY)', () => {
  test('asks inquirer for a "select" prompt, not the removed "list" type', async () => {
    const originalIsTTY = process.stdin.isTTY;
    const originalPrompt = inquirer.prompt;
    let capturedQuestions;

    process.stdin.isTTY = true;
    inquirer.prompt = async questions => {
      capturedQuestions = questions;
      return { value: 'b' };
    };

    try {
      const value = await Prompts.select('Pick one', [
        { name: 'A', value: 'a' },
        { name: 'B', value: 'b' },
      ]);

      expect(value).toBe('b');
      expect(capturedQuestions[0].type).toBe('select');
    } finally {
      process.stdin.isTTY = originalIsTTY;
      inquirer.prompt = originalPrompt;
    }
  });
});
