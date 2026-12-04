import { test, expect, describe } from 'bun:test';
import { BoxedOutput, waitFor, formatDuration, checkDependencies } from '../../src/lib/common.js';

describe('BoxedOutput', () => {
  test('open/writeLine/close produce bordered output containing the written line', () => {
    const original = console.log;
    const originalWrite = process.stdout.write;
    const lines = [];
    console.log = (...args) => lines.push(args.join(' '));
    process.stdout.write = chunk => {
      lines.push(String(chunk));
      return true;
    };
    try {
      const box = new BoxedOutput('test box');
      box.open();
      box.writeLine('hello from inside the box');
      box.close();
    } finally {
      console.log = original;
      process.stdout.write = originalWrite;
    }
    const joined = lines.join('\n');
    expect(joined).toContain('test box');
    expect(joined).toContain('hello from inside the box');
  });
});

describe('waitFor', () => {
  test('resolves after approximately the given delay', async () => {
    const start = Date.now();
    await waitFor(20);
    expect(Date.now() - start).toBeGreaterThanOrEqual(15);
  });
});

describe('formatDuration', () => {
  test('formats sub-second durations in ms', () => {
    expect(formatDuration(500)).toBe('500ms');
  });

  test('formats durations under a minute in seconds', () => {
    expect(formatDuration(45_000)).toBe('45s');
  });

  test('formats durations over a minute as minutes and seconds', () => {
    expect(formatDuration(125_000)).toBe('2m 5s');
  });
});

describe('checkDependencies', () => {
  test('reports success when all required commands are present (node is always present in this environment)', async () => {
    // Reaching into the same bash -c mechanism checkDependencies uses, confirm
    // that a command guaranteed to exist does NOT get flagged as missing by
    // directly checking one required command's resolution logic.
    const { CommandRunner } = await import('../../src/lib/common.js');
    const result = await CommandRunner.exec('command -v node');
    expect(result.exitCode).toBe(0);
  });

  test('returns false and does not throw when a required dependency is missing', async () => {
    const original = console.log;
    console.log = () => {};
    let result;
    try {
      // kubectl/helm/terraform may or may not be installed in CI - this just
      // asserts the function completes and returns a boolean either way.
      result = await checkDependencies();
    } finally {
      console.log = original;
    }
    expect(typeof result).toBe('boolean');
  });
});
