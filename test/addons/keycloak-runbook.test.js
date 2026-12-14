import { test, expect, describe } from 'bun:test';
import { envVarsFor, generate, cleanup } from '../../addons/keycloak/runbook.js';

describe('addons/keycloak/runbook.js', () => {
  test('envVarsFor declares all four Keycloak/Postgres credentials as required', () => {
    const names = envVarsFor({}).map(v => v.name);
    expect(names.sort()).toEqual([
      'KEYCLOAK_ADMIN_PASSWORD',
      'KEYCLOAK_ADMIN_USERNAME',
      'KEYCLOAK_POSTGRES_PASSWORD',
      'KEYCLOAK_POSTGRES_USER',
    ]);
    expect(envVarsFor({}).every(v => v.required)).toBe(true);
  });

  test('generate renders the postgres and keycloak manifests with credential placeholders, never literal process.env values', async () => {
    const orig = { ...process.env };
    process.env.KEYCLOAK_ADMIN_USERNAME = 'real-admin';
    process.env.KEYCLOAK_ADMIN_PASSWORD = 'real-secret';
    process.env.KEYCLOAK_POSTGRES_USER = 'real-pguser';
    process.env.KEYCLOAK_POSTGRES_PASSWORD = 'real-pgsecret';
    try {
      const md = await generate({ namespace: 'keycloak' });
      expect(md).toContain('${KEYCLOAK_ADMIN_USERNAME}');
      expect(md).toContain('${KEYCLOAK_ADMIN_PASSWORD}');
      expect(md).toContain('${KEYCLOAK_POSTGRES_USER}');
      expect(md).toContain('${KEYCLOAK_POSTGRES_PASSWORD}');
      expect(md).not.toContain('real-admin');
      expect(md).not.toContain('real-secret');
      expect(md).not.toContain('real-pguser');
      expect(md).not.toContain('real-pgsecret');
    } finally {
      process.env = orig;
    }
  });

  test('generate references the exported KEYCLOAK_IMAGE/KEYCLOAK_POSTGRES_VERSION env vars instead of hardcoding the resolved values', async () => {
    const md = await generate({ namespace: 'keycloak' });
    expect(md).toContain('${KEYCLOAK_IMAGE}');
    expect(md).toContain('${KEYCLOAK_POSTGRES_VERSION}');
    expect(md).not.toContain(
      'australia-southeast1-docker.pkg.dev/field-engineering-apac/kasunt/keycloak:26.8.2',
    );
    expect(md).not.toContain('18.7-alpine');
  });

  test('generate includes a dedicated Gateway/HTTPRoute section when hostname is set', async () => {
    const md = await generate({ namespace: 'keycloak', hostname: '${DOMAINS_CORE_KEYCLOAK}' });
    expect(md).toContain('${DOMAINS_CORE_KEYCLOAK}');
    expect(md).toContain('HTTPRoute');
  });

  test('cleanup deletes the whole namespace', () => {
    expect(cleanup({ namespace: 'keycloak' })).toContain('kubectl delete namespace keycloak');
  });
});
