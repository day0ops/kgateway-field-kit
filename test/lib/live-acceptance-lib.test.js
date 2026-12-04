import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { execaSync } from 'execa';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const LIB = join(import.meta.dir, '../live/enterprise-capabilities-tour/lib.sh');

describe('enterprise-capabilities-tour live acceptance lib.sh', () => {
  let bin;
  beforeAll(() => {
    // lib.sh checks these exist when sourced; the assertion under test never calls them.
    bin = mkdtempSync(join(tmpdir(), 'kgw-live-lib-'));
    for (const cmd of ['kubectl', 'curl', 'jq', 'base64']) {
      writeFileSync(join(bin, cmd), '#!/bin/sh\nexit 0\n');
      chmodSync(join(bin, cmd), 0o755);
    }
  });
  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  function assertConnectionFailed(curlExit) {
    const { stdout } = execaSync(
      'bash',
      ['-c', `source "${LIB}"; assert_connection_failed step ${curlExit}; echo "$PASS/$FAIL"`],
      {
        env: { PATH: `${bin}:${process.env.PATH}` },
      },
    );
    return stdout.trim().split('\n').at(-1);
  }

  test('assert_connection_failed passes only on a TLS handshake rejection (curl exit 35 or 56)', () => {
    expect(assertConnectionFailed(35)).toBe('1/0');
    expect(assertConnectionFailed(56)).toBe('1/0');
  });

  test('assert_connection_failed fails on DNS failure, refused connection, timeout, or success - none of them reach the TLS policy', () => {
    for (const curlExit of [0, 6, 7, 28]) {
      expect({ curlExit, result: assertConnectionFailed(curlExit) }).toEqual({
        curlExit,
        result: '0/1',
      });
    }
  });
});
