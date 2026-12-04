import { test, expect, describe } from 'bun:test';
import { envVarsFor, generate, cleanup } from '../../features/auth-jwt-realm/runbook.js';

describe('features/auth-jwt-realm/runbook.js', () => {
  test('envVarsFor declares the Keycloak admin credentials, plus the default demo-viewer/demo-admin passwords when no config.users is set', () => {
    const names = envVarsFor({}).map(v => v.name);
    expect(names.sort()).toEqual([
      'KEYCLOAK_ADMIN_PASSWORD',
      'KEYCLOAK_ADMIN_USERNAME',
      'WALKTHROUGH_DEMO_ADMIN_PASSWORD',
      'WALKTHROUGH_DEMO_VIEWER_PASSWORD',
    ]);
    expect(envVarsFor({}).every(v => v.required)).toBe(true);
  });

  test('envVarsFor declares the shared demo password instead, when config.users is set', () => {
    const names = envVarsFor({ users: [{ username: 'skygate-admin' }] }).map(v => v.name);
    expect(names.sort()).toEqual([
      'KEYCLOAK_ADMIN_PASSWORD',
      'KEYCLOAK_ADMIN_USERNAME',
      'SKYGATE_DEMO_PASSWORD',
    ]);
  });

  test('generate describes the Admin-API bootstrap without emitting a Kubernetes resource', () => {
    const md = generate({ realm: 'kgateway-demo', clientId: 'skygate' });
    expect(md).toContain('kgateway-demo');
    expect(md).toContain('Admin API');
    expect(md).not.toContain('apiVersion:');
  });

  test('generate with no config.users renders a real curl sequence: admin token, realm, client, then the default demo-viewer/demo-admin users', () => {
    const md = generate({
      realm: 'kgateway-demo',
      clientId: 'skygate',
      keycloakBaseUrl: 'https://${DOMAINS_CORE_KEYCLOAK}',
    });

    // Admin token, same pattern as cleanup()'s.
    expect(md).toContain(
      'KEYCLOAK_ADMIN_TOKEN=$(curl -s -X POST "https://${DOMAINS_CORE_KEYCLOAK}/realms/master/protocol/openid-connect/token"',
    );
    expect(md).toContain('--data-urlencode "username=${KEYCLOAK_ADMIN_USERNAME}"');
    expect(md).toContain('--data-urlencode "password=${KEYCLOAK_ADMIN_PASSWORD}"');

    // Realm and client creation.
    expect(md).toContain('curl -s -X POST "https://${DOMAINS_CORE_KEYCLOAK}/admin/realms"');
    expect(md).toContain('"realm":"kgateway-demo"');
    expect(md).toContain(
      'curl -s -X POST "https://${DOMAINS_CORE_KEYCLOAK}/admin/realms/kgateway-demo/clients"',
    );
    expect(md).toContain('"clientId":"skygate"');

    // Default demo-viewer/demo-admin users, with their real credential placeholders only.
    expect(md).toContain('"username":"demo-viewer"');
    expect(md).toContain('"username":"demo-admin"');
    expect(md).toContain('${WALKTHROUGH_DEMO_VIEWER_PASSWORD}');
    expect(md).toContain('${WALKTHROUGH_DEMO_ADMIN_PASSWORD}');
    expect(md).toContain('$DEMO_ADMIN_ID/role-mappings/realm');

    // Role assignment looks the role up first (GET .../roles/<name>) and POSTs the full
    // {id, name} representation, not just {name} - Keycloak's role-mappings endpoint requires id.
    expect(md).toContain(
      'curl -s "https://${DOMAINS_CORE_KEYCLOAK}/admin/realms/kgateway-demo/roles/demo-admin"',
    );
    expect(md).toMatch(/-d '\[\{"id":"'"\$\w+"'","name":"demo-admin"\}\]'/);

    // No groups configured - no protocol-mapper step.
    expect(md).not.toContain('protocol-mappers/models');

    // Never the live feature's dangerous hardcoded fallback passwords or any other literal secret.
    expect(md).not.toContain('demo-viewer-pw');
    expect(md).not.toContain('demo-admin-pw');
  });

  test('generate with config.groups/config.users renders the groups protocol-mapper, group creation, and the configured users with the shared demo password placeholder, never a literal', () => {
    const md = generate({
      realm: 'kgateway-portal',
      clientId: 'skygate-portal',
      keycloakBaseUrl: 'https://${DOMAINS_CORE_KEYCLOAK}',
      groups: ['admin', 'users'],
      users: [
        {
          username: 'skygate-admin',
          email: 'skygate-admin@skygate.demo',
          firstName: 'Skygate',
          lastName: 'Admin',
          groups: ['admin'],
          realmRoles: ['demo-admin'],
        },
        {
          username: 'skygate-joe',
          email: 'skygate-joe@skygate.demo',
          firstName: 'Joe',
          lastName: 'Skygate',
          groups: ['users'],
        },
      ],
    });

    // The groups protocol-mapper (adds the `groups` OIDC claim) must run before group creation,
    // looking up the client's internal UUID first - Keycloak's client list is keyed by clientId,
    // not the internal id the protocol-mappers endpoint needs.
    const protocolMapperIdx = md.indexOf('protocol-mappers/models');
    const groupCreateIdx = md.indexOf(
      'curl -s -X POST "https://${DOMAINS_CORE_KEYCLOAK}/admin/realms/kgateway-portal/groups"',
    );
    expect(protocolMapperIdx).toBeGreaterThan(-1);
    expect(protocolMapperIdx).toBeLessThan(groupCreateIdx);
    expect(md).toContain(
      'curl -s "https://${DOMAINS_CORE_KEYCLOAK}/admin/realms/kgateway-portal/clients?clientId=skygate-portal"',
    );
    expect(md).toContain(
      '"name":"groups","protocol":"openid-connect","protocolMapper":"oidc-group-membership-mapper"',
    );
    expect(md).toContain('"claim.name":"groups"');

    expect(md).toContain('"name":"admin"');
    expect(md).toContain('"name":"users"');

    expect(md).toContain('"username":"skygate-admin"');
    expect(md).toContain('"username":"skygate-joe"');
    expect(md).toContain('"groups":["/admin"]');
    expect(md).toContain('"groups":["/users"]');
    expect(md).toContain('${SKYGATE_DEMO_PASSWORD}');

    // The configured user's realmRoles assignment also looks the role up first and POSTs the
    // full {id, name} representation.
    expect(md).toContain(
      'curl -s "https://${DOMAINS_CORE_KEYCLOAK}/admin/realms/kgateway-portal/roles/demo-admin"',
    );
    expect(md).toMatch(/-d '\[\{"id":"'"\$\w+"'","name":"demo-admin"\}\]'/);

    // Never a demo-viewer/demo-admin default user, and never any hardcoded demo password literal.
    expect(md).not.toContain('"username":"demo-viewer"');
    expect(md).not.toContain('"username":"demo-admin"');
    expect(md).not.toContain('demo-viewer-pw');
    expect(md).not.toContain('demo-admin-pw');
    expect(md).not.toContain('shared-demo-pw');
  });

  test('cleanup deletes the realm via the Admin API, authenticating with credential placeholders only', () => {
    const md = cleanup({
      realm: 'kgateway-portal',
      keycloakBaseUrl: 'https://${DOMAINS_CORE_KEYCLOAK}',
    });
    expect(md).toContain(
      '"https://${DOMAINS_CORE_KEYCLOAK}/realms/master/protocol/openid-connect/token"',
    );
    expect(md).toContain('--data-urlencode "username=${KEYCLOAK_ADMIN_USERNAME}"');
    expect(md).toContain('--data-urlencode "password=${KEYCLOAK_ADMIN_PASSWORD}"');
    expect(md).toContain(
      'curl -s -X DELETE "https://${DOMAINS_CORE_KEYCLOAK}/admin/realms/kgateway-portal"',
    );
    expect(md).not.toMatch(/^#/m);
  });
});
