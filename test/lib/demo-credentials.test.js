import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { requireDemoPassword, DEMO_PASSWORD_ENV_VAR } from '../../src/lib/demo-credentials.js';

describe('requireDemoPassword', () => {
  let original;
  beforeEach(() => {
    original = process.env[DEMO_PASSWORD_ENV_VAR];
  });
  afterEach(() => {
    if (original === undefined) delete process.env[DEMO_PASSWORD_ENV_VAR];
    else process.env[DEMO_PASSWORD_ENV_VAR] = original;
  });

  test('returns the env var value when set', () => {
    process.env[DEMO_PASSWORD_ENV_VAR] = 'a-real-password';
    expect(requireDemoPassword()).toBe('a-real-password');
  });

  test('throws naming the missing env var when unset', () => {
    delete process.env[DEMO_PASSWORD_ENV_VAR];
    expect(() => requireDemoPassword()).toThrow(/SKYGATE_DEMO_PASSWORD/);
  });
});
