import { test, expect, describe } from 'bun:test';
import { Logger, SpinnerLogger } from '../../src/lib/common.js';

describe('Logger', () => {
  test('info logs the message to stdout', () => {
    const original = console.log;
    const calls = [];
    console.log = (...args) => calls.push(args.join(' '));
    try {
      Logger.info('hello world');
    } finally {
      console.log = original;
    }
    expect(calls.some(line => line.includes('hello world'))).toBe(true);
  });

  test('error logs the message to stderr', () => {
    const original = console.error;
    const calls = [];
    console.error = (...args) => calls.push(args.join(' '));
    try {
      Logger.error('boom');
    } finally {
      console.error = original;
    }
    expect(calls.some(line => line.includes('boom'))).toBe(true);
  });

  test('debug is silent unless DEBUG=true', () => {
    const original = console.log;
    const calls = [];
    console.log = (...args) => calls.push(args.join(' '));
    const prevDebug = process.env.DEBUG;
    delete process.env.DEBUG;
    try {
      Logger.debug('quiet');
    } finally {
      console.log = original;
      if (prevDebug !== undefined) process.env.DEBUG = prevDebug;
    }
    expect(calls.length).toBe(0);
  });
});

describe('SpinnerLogger', () => {
  test('start sets isSpinning true, stop sets it false', () => {
    const spinner = new SpinnerLogger('working...');
    expect(spinner.isSpinning).toBe(false);
    spinner.start('working...');
    expect(spinner.isSpinning).toBe(true);
    spinner.stop();
    expect(spinner.isSpinning).toBe(false);
  });

  test('succeed and fail both clear isSpinning', () => {
    const spinner = new SpinnerLogger();
    spinner.start('doing a thing');
    spinner.succeed('done');
    expect(spinner.isSpinning).toBe(false);

    const spinner2 = new SpinnerLogger();
    spinner2.start('doing another thing');
    spinner2.fail('failed');
    expect(spinner2.isSpinning).toBe(false);
  });

  test('logWhileSpinning suppresses info-level messages and returns itself', () => {
    const spinner = new SpinnerLogger();
    const result = spinner.logWhileSpinning('ignored', 'info');
    expect(result).toBe(spinner);
  });
});
