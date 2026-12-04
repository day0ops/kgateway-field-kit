import { test, expect, describe } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TerraformRunner, EnvFileWriter } from '../../src/lib/provisioner.js';

describe('TerraformRunner.parseErrorOutput', () => {
  test('recognizes missing AWS credentials and suggests aws configure/sso login', () => {
    const hint = TerraformRunner.parseErrorOutput(
      'No valid credential sources found for provider["aws"]',
    );
    expect(hint).toContain('AWS credentials not found or invalid');
    expect(hint).toContain('aws configure');
  });

  test('recognizes an expired AWS SSO session', () => {
    const hint = TerraformRunner.parseErrorOutput(
      'failed to refresh cached credentials, refresh cached SSO token',
    );
    expect(hint).toContain('aws sso login');
  });

  test('recognizes missing GCP application-default credentials', () => {
    const hint = TerraformRunner.parseErrorOutput('could not find default credentials');
    expect(hint).toContain('gcloud auth application-default login');
  });

  test('recognizes Azure auth failures', () => {
    const hint = TerraformRunner.parseErrorOutput('AuthorizationFailed: AADSTS700016');
    expect(hint).toContain('az login');
  });

  test('returns null for unrecognized output', () => {
    expect(TerraformRunner.parseErrorOutput('some totally unrelated terraform error')).toBe(null);
  });
});

describe('EnvFileWriter', () => {
  test('escapeEnvValue quotes values containing whitespace or special characters', () => {
    expect(EnvFileWriter.escapeEnvValue('plain')).toBe('plain');
    expect(EnvFileWriter.escapeEnvValue('has space')).toBe('"has space"');
    expect(EnvFileWriter.escapeEnvValue(null)).toBe('""');
  });

  test('writeEnvFiles writes both a sourceable shell script and a .env file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kgw-envfile-'));
    try {
      const { envShPath, envDotenvPath } = EnvFileWriter.writeEnvFiles(dir, [
        { key: 'CLUSTER_NAME', value: 'demo' },
        { key: 'REGION', value: 'ap-southeast-2' },
      ]);

      const shContent = readFileSync(envShPath, 'utf8');
      const dotenvContent = readFileSync(envDotenvPath, 'utf8');

      expect(shContent).toContain('export CLUSTER_NAME="demo"');
      expect(dotenvContent).toContain('CLUSTER_NAME=demo');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('envSubst replaces ${VAR} placeholders from the given env map', () => {
    const result = EnvFileWriter.envSubst('hello ${NAME}', { NAME: 'world' });
    expect(result).toBe('hello world');
  });

  test('envSubst leaves unresolved placeholders untouched', () => {
    const result = EnvFileWriter.envSubst('hello ${UNSET_VAR_XYZ}', {});
    expect(result).toBe('hello ${UNSET_VAR_XYZ}');
  });
});
