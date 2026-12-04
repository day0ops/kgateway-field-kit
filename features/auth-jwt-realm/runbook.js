import { DEMO_PASSWORD_ENV_VAR } from '../../src/lib/demo-credentials.js';

const DEFAULT_REALM = 'kgateway-demo';
const DEFAULT_CLIENT_ID = 'skygate';
const DEFAULT_KEYCLOAK_BASE_URL = 'http://keycloak.keycloak.svc.cluster.local:8080';
const DEFAULT_REDIRECT_URIS = ['http://127.0.0.1:*'];

/**
 * Environment variables this feature's real install references, for the runbook's prerequisites
 * section. Mirrors AuthJwtRealmFeature#validate() (the two Keycloak admin credentials, always
 * required) plus whichever demo-user password `generate()` below actually renders for this
 * config: the shared demo password when `config.users` is set, or the two default-user passwords
 * when it falls back to creating `demo-viewer`/`demo-admin` (same branch deploy() itself takes).
 * @param {object} cfg - resolved feature config (users).
 * @returns {Array<{name: string, required: boolean, description: string}>}
 */
export function envVarsFor(cfg) {
  const vars = [
    {
      name: 'KEYCLOAK_ADMIN_USERNAME',
      required: true,
      description: 'Keycloak bootstrap admin username',
    },
    {
      name: 'KEYCLOAK_ADMIN_PASSWORD',
      required: true,
      description: 'Keycloak bootstrap admin password',
    },
  ];
  if (cfg.users?.length) {
    vars.push({
      name: DEMO_PASSWORD_ENV_VAR,
      required: true,
      description: 'Shared password for the configured demo users',
    });
  } else {
    vars.push(
      {
        name: 'WALKTHROUGH_DEMO_VIEWER_PASSWORD',
        required: true,
        description:
          "Password for the default demo-viewer user (replaces the live feature's insecure hardcoded fallback)",
      },
      {
        name: 'WALKTHROUGH_DEMO_ADMIN_PASSWORD',
        required: true,
        description:
          "Password for the default demo-admin user (replaces the live feature's insecure hardcoded fallback)",
      },
    );
  }
  return vars;
}

/** `curl` lines authenticating with the shell-local $KEYCLOAK_ADMIN_TOKEN obtained below, with or
 * without a JSON body - credentials are never resolved here, only the placeholder token variable. */
function authedCurl(method, url, body) {
  if (body === undefined) {
    return [
      `curl -s -X ${method} "${url}" \\`,
      '  -H "Authorization: Bearer ${KEYCLOAK_ADMIN_TOKEN}"',
    ];
  }
  return [
    `curl -s -X ${method} "${url}" \\`,
    '  -H "Authorization: Bearer ${KEYCLOAK_ADMIN_TOKEN}" -H "Content-Type: application/json" \\',
    `  -d '${JSON.stringify(body)}'`,
  ];
}

/** Looks a user up by username (mirrors AuthJwtRealmFeature#createUser's own lookup, needed
 * because Keycloak's user-create response carries no body) and stores its id in `shellVar`. */
function lookupUserIdLines(keycloakBaseUrl, realm, username, shellVar) {
  return [
    `${shellVar}=$(curl -s "${keycloakBaseUrl}/admin/realms/${realm}/users?username=${username}&exact=true" \\`,
    '  -H "Authorization: Bearer ${KEYCLOAK_ADMIN_TOKEN}" | jq -r .[0].id)',
  ];
}

/** `curl` lines resetting a looked-up user's password to `passwordPlaceholder` (a literal
 * `${VAR}` shell placeholder, never a resolved value), mirroring AuthJwtRealmFeature#createUser's
 * own dedicated reset-password call. */
function resetPasswordLines(keycloakBaseUrl, realm, shellVar, passwordPlaceholder) {
  return [
    `curl -s -X PUT "${keycloakBaseUrl}/admin/realms/${realm}/users/$${shellVar}/reset-password" \\`,
    '  -H "Authorization: Bearer ${KEYCLOAK_ADMIN_TOKEN}" -H "Content-Type: application/json" \\',
    `  -d '{"type":"password","value":"${passwordPlaceholder}","temporary":false}'`,
  ];
}

/**
 * `curl` lines assigning a realm role to a looked-up user, mirroring AuthJwtRealmFeature's own
 * `getRealmRole` + `assignRealmRole`: the role-mappings endpoint needs the role's full
 * representation (`id` + `name`), not just its name, so this looks the role up by name first
 * (storing its id in `roleIdVar`) before POSTing `[{id, name}]` to the dedicated role-mappings
 * endpoint (Keycloak silently ignores a `realmRoles` field sent directly in the user create/update
 * body).
 */
function assignRealmRoleLines(keycloakBaseUrl, realm, userShellVar, roleName, roleIdVar) {
  return [
    `${roleIdVar}=$(curl -s "${keycloakBaseUrl}/admin/realms/${realm}/roles/${roleName}" \\`,
    '  -H "Authorization: Bearer ${KEYCLOAK_ADMIN_TOKEN}" | jq -r .id)',
    `curl -s -X POST "${keycloakBaseUrl}/admin/realms/${realm}/users/$${userShellVar}/role-mappings/realm" \\`,
    '  -H "Authorization: Bearer ${KEYCLOAK_ADMIN_TOKEN}" -H "Content-Type: application/json" \\',
    `  -d '[{"id":"'"$${roleIdVar}"'","name":"${roleName}"}]'`,
  ];
}

/**
 * `curl` lines adding the `groups` OIDC claim to the client's tokens, mirroring
 * AuthJwtRealmFeature#createGroupsProtocolMapper - needs the client's internal UUID first
 * (`getClientInternalId`: the clients list endpoint is the only way to resolve clientId -> id).
 * Runs once, before any group is created, exactly matching `deploy()`'s own ordering.
 */
function createGroupsProtocolMapperLines(keycloakBaseUrl, realm, clientId) {
  return [
    `CLIENT_INTERNAL_ID=$(curl -s "${keycloakBaseUrl}/admin/realms/${realm}/clients?clientId=${clientId}" \\`,
    '  -H "Authorization: Bearer ${KEYCLOAK_ADMIN_TOKEN}" | jq -r \'.[0].id\')',
    ...authedCurl(
      'POST',
      `${keycloakBaseUrl}/admin/realms/${realm}/clients/$CLIENT_INTERNAL_ID/protocol-mappers/models`,
      {
        name: 'groups',
        protocol: 'openid-connect',
        protocolMapper: 'oidc-group-membership-mapper',
        config: {
          'claim.name': 'groups',
          'access.token.claim': 'true',
          'id.token.claim': 'true',
          'userinfo.token.claim': 'true',
        },
      },
    ),
  ];
}

/**
 * Renders a connected, runnable bash sequence reproducing AuthJwtRealmFeature#deploy()'s Admin-API
 * bootstrap: an admin token (same pattern as this file's own cleanup()), the realm, the OIDC
 * client, then either the configured `groups`/`users` or - when neither is configured, mirroring
 * deploy()'s own fallback branch - the two default `demo-viewer`/`demo-admin` users.
 *
 * Every password is rendered as a literal `${VAR}` shell placeholder - never a resolved value and
 * never the live feature's hardcoded fallback strings (`demo-viewer-pw`/`demo-admin-pw`), which
 * this document must never leak. `config.users` uses the shared demo password
 * (`${SKYGATE_DEMO_PASSWORD}`, via `requireDemoPassword()`, same as PortalDemoDataFeature); the
 * fallback default users use `${WALKTHROUGH_DEMO_VIEWER_PASSWORD}`/`${WALKTHROUGH_DEMO_ADMIN_PASSWORD}`.
 * @param {object} cfg - resolved feature config (realm, clientId, keycloakBaseUrl, redirectUris,
 *   webOrigins, groups, users).
 * @returns {string} markdown
 */
export function generate(cfg) {
  const realm = cfg.realm || DEFAULT_REALM;
  const clientId = cfg.clientId || DEFAULT_CLIENT_ID;
  const keycloakBaseUrl = cfg.keycloakBaseUrl || DEFAULT_KEYCLOAK_BASE_URL;
  const redirectUris = cfg.redirectUris || DEFAULT_REDIRECT_URIS;
  const groups = cfg.groups || null;
  const users = cfg.users || null;

  const lines = [
    '### auth-jwt-realm',
    '',
    `Bootstrap the Keycloak realm '${realm}' and OIDC client '${clientId}' via the Admin API.`,
    '',
    'This step runs live during deploy (not a Kubernetes resource) - get an admin token:',
    '',
    '```bash',
    `KEYCLOAK_ADMIN_TOKEN=$(curl -s -X POST "${keycloakBaseUrl}/realms/master/protocol/openid-connect/token" \\`,
    '  -d grant_type=password -d client_id=admin-cli \\',
    '  --data-urlencode "username=${KEYCLOAK_ADMIN_USERNAME}" \\',
    '  --data-urlencode "password=${KEYCLOAK_ADMIN_PASSWORD}" | jq -r .access_token)',
    '```',
    '',
    'Create the realm:',
    '',
    '```bash',
    ...authedCurl('POST', `${keycloakBaseUrl}/admin/realms`, { realm, enabled: true }),
    '```',
    '',
    'Create the OIDC client:',
    '',
    '```bash',
    ...authedCurl('POST', `${keycloakBaseUrl}/admin/realms/${realm}/clients`, {
      clientId,
      publicClient: true,
      directAccessGrantsEnabled: true,
      standardFlowEnabled: true,
      redirectUris,
      attributes: { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': '+' },
      ...(cfg.webOrigins ? { webOrigins: cfg.webOrigins } : {}),
    }),
    '```',
  ];

  if (groups?.length) {
    lines.push(
      '',
      "Add the `groups` claim to the client's tokens, then create each configured group:",
      '',
      '```bash',
      ...createGroupsProtocolMapperLines(keycloakBaseUrl, realm, clientId),
    );
    for (const groupName of groups) {
      lines.push(
        ...authedCurl('POST', `${keycloakBaseUrl}/admin/realms/${realm}/groups`, {
          name: groupName,
        }),
      );
    }
    lines.push('```');
  }

  if (users?.length) {
    lines.push(
      '',
      `Create each configured user, assigning the shared demo password in \`\${${DEMO_PASSWORD_ENV_VAR}}\`:`,
      '',
      '```bash',
    );
    users.forEach((u, i) => {
      const shellVar = `USER_${i}_ID`;
      const body = {
        username: u.username,
        enabled: true,
        email: u.email,
        emailVerified: true,
        firstName: u.firstName,
        lastName: u.lastName,
      };
      if (u.groups) body.groups = u.groups.map(g => `/${g}`);

      lines.push(...authedCurl('POST', `${keycloakBaseUrl}/admin/realms/${realm}/users`, body));
      lines.push(...lookupUserIdLines(keycloakBaseUrl, realm, u.username, shellVar));
      (u.realmRoles || []).forEach((roleName, j) => {
        lines.push(
          ...assignRealmRoleLines(
            keycloakBaseUrl,
            realm,
            shellVar,
            roleName,
            `USER_${i}_ROLE_${j}_ID`,
          ),
        );
      });
      lines.push(
        ...resetPasswordLines(keycloakBaseUrl, realm, shellVar, '${' + DEMO_PASSWORD_ENV_VAR + '}'),
      );
    });
    lines.push('```');
  } else {
    lines.push(
      '',
      "No `groups`/`users` configured - create the default `demo-admin` realm role and the two default demo users (their passwords - never the live feature's insecure hardcoded fallback values - come from the placeholders below):",
      '',
      '```bash',
      ...authedCurl('POST', `${keycloakBaseUrl}/admin/realms/${realm}/roles`, {
        name: 'demo-admin',
      }),
      '',
      ...authedCurl('POST', `${keycloakBaseUrl}/admin/realms/${realm}/users`, {
        username: 'demo-viewer',
        enabled: true,
        email: 'demo-viewer@kgateway.demo',
        emailVerified: true,
        firstName: 'Demo',
        lastName: 'Viewer',
      }),
      ...lookupUserIdLines(keycloakBaseUrl, realm, 'demo-viewer', 'DEMO_VIEWER_ID'),
      ...resetPasswordLines(
        keycloakBaseUrl,
        realm,
        'DEMO_VIEWER_ID',
        '${WALKTHROUGH_DEMO_VIEWER_PASSWORD}',
      ),
      '',
      ...authedCurl('POST', `${keycloakBaseUrl}/admin/realms/${realm}/users`, {
        username: 'demo-admin',
        enabled: true,
        email: 'demo-admin@kgateway.demo',
        emailVerified: true,
        firstName: 'Demo',
        lastName: 'Admin',
      }),
      ...lookupUserIdLines(keycloakBaseUrl, realm, 'demo-admin', 'DEMO_ADMIN_ID'),
      ...assignRealmRoleLines(
        keycloakBaseUrl,
        realm,
        'DEMO_ADMIN_ID',
        'demo-admin',
        'DEMO_ADMIN_ROLE_ID',
      ),
      ...resetPasswordLines(
        keycloakBaseUrl,
        realm,
        'DEMO_ADMIN_ID',
        '${WALKTHROUGH_DEMO_ADMIN_PASSWORD}',
      ),
      '```',
    );
  }

  return lines.join('\n') + '\n';
}

/**
 * Renders the commands removing the realm this feature bootstrapped, mirroring
 * AuthJwtRealmFeature#cleanup() in features/auth-jwt-realm/index.js: an admin token via the master
 * realm's password grant, then a DELETE on the realm. Credentials appear only as placeholders.
 * No heading of its own - it renders inside the use case's Cleanup subsection.
 * @param {object} cfg - resolved feature config (realm, keycloakBaseUrl).
 * @returns {string} markdown
 */
export function cleanup(cfg) {
  const realm = cfg.realm || DEFAULT_REALM;
  const keycloakBaseUrl = cfg.keycloakBaseUrl || DEFAULT_KEYCLOAK_BASE_URL;

  return [
    `Delete the Keycloak realm '${realm}' via the Admin API:`,
    '',
    '```bash',
    `KEYCLOAK_ADMIN_TOKEN=$(curl -s -X POST "${keycloakBaseUrl}/realms/master/protocol/openid-connect/token" \\`,
    '  -d grant_type=password -d client_id=admin-cli \\',
    '  --data-urlencode "username=${KEYCLOAK_ADMIN_USERNAME}" \\',
    '  --data-urlencode "password=${KEYCLOAK_ADMIN_PASSWORD}" | jq -r .access_token)',
    `curl -s -X DELETE "${keycloakBaseUrl}/admin/realms/${realm}" -H "Authorization: Bearer \${KEYCLOAK_ADMIN_TOKEN}"`,
    '```',
    '',
  ].join('\n');
}
