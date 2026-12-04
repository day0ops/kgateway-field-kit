import { DEMO_PASSWORD_ENV_VAR } from '../../src/lib/demo-credentials.js';

const DEFAULT_KEYCLOAK_BASE_URL = 'http://keycloak.keycloak.svc.cluster.local:8080';

/**
 * Environment variables this feature's real install references, for the runbook's prerequisites
 * section. Mirrors PortalDemoDataFeature which calls requireDemoPassword().
 * @param {object} _cfg - resolved feature config (unused).
 * @returns {Array<{name: string, required: boolean, description: string}>}
 */
export function envVarsFor(_cfg) {
  return [
    {
      name: DEMO_PASSWORD_ENV_VAR,
      required: true,
      description: 'Shared password for demo Portal users',
    },
  ];
}

/** A bash-safe, upper-snake-case variable name derived from a username, for the shell variables
 * holding each distinct user's access token/created-resource ids below. */
function shellVarFor(username) {
  return String(username)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '_');
}

/** `curl` lines logging in via Keycloak's password grant, mirroring PortalDemoDataFeature#getUserToken -
 * the password is always the shared demo-password placeholder, never a resolved value. */
function loginLines(keycloakBaseUrl, realm, clientId, username, shellVar) {
  return [
    `${shellVar}=$(curl -s -X POST "${keycloakBaseUrl}/realms/${realm}/protocol/openid-connect/token" \\`,
    '  -d grant_type=password \\',
    `  -d client_id=${clientId} \\`,
    `  --data-urlencode "username=${username}" \\`,
    `  --data-urlencode "password=\${${DEMO_PASSWORD_ENV_VAR}}" | jq -r .access_token)`,
  ];
}

/** `curl` line registering a logged-in user with the Portal (GET /me), mirroring
 * PortalDemoDataFeature#registerUser. */
function registerLines(portalApiUrl, tokenVar) {
  return [`curl -s "${portalApiUrl}/me" -H "Authorization: Bearer $${tokenVar}" > /dev/null`];
}

/**
 * Renders a connected, runnable bash sequence reproducing PortalDemoDataFeature#deploy(): log in
 * as each distinct team owner and the Portal admin (password grant), register each with the
 * Portal, then create each team/app/subscription and approve it as the admin. Every password is
 * the shared demo-password placeholder (`${SKYGATE_DEMO_PASSWORD}`, via requireDemoPassword()) -
 * never a resolved value.
 * @param {object} cfg - resolved feature config (realm, clientId, keycloakBaseUrl, portalApiUrl,
 *   adminUsername, teams array with owner/teamName/appName/apiProductId).
 * @returns {string} markdown
 */
export function generate(cfg) {
  const realm = cfg.realm;
  const clientId = cfg.clientId;
  const keycloakBaseUrl = cfg.keycloakBaseUrl || DEFAULT_KEYCLOAK_BASE_URL;
  const portalApiUrl = cfg.portalApiUrl;
  const adminUsername = cfg.adminUsername;
  const teams = cfg.teams || [];

  const lines = [
    '### portal-demo-data',
    '',
    "Seed the Developer Portal with demo team/app/subscription data via the Portal's own REST API",
    '- this step runs live after Kubernetes sync (not a Kubernetes resource).',
    '',
  ];

  if (teams.length === 0) {
    lines.push('No `teams` configured - nothing to seed.');
    return lines.join('\n') + '\n';
  }

  const tokenVarFor = username => `${shellVarFor(username)}_TOKEN`;
  const owners = [...new Set(teams.map(t => t.owner))];

  lines.push(
    'Log in as each distinct team owner and the Portal admin (password grant), then register each with the Portal:',
    '',
    '```bash',
  );
  for (const owner of owners) {
    lines.push(...loginLines(keycloakBaseUrl, realm, clientId, owner, tokenVarFor(owner)));
    lines.push(...registerLines(portalApiUrl, tokenVarFor(owner)));
  }
  if (adminUsername) {
    lines.push(...loginLines(keycloakBaseUrl, realm, clientId, adminUsername, 'ADMIN_TOKEN'));
    lines.push(...registerLines(portalApiUrl, 'ADMIN_TOKEN'));
  }
  lines.push('```');

  lines.push(
    '',
    'Create each team, its app, and its API product subscription - approving the subscription as the admin:',
    '',
    '```bash',
  );
  teams.forEach(({ owner, teamName, appName, apiProductId }, i) => {
    const ownerTokenVar = tokenVarFor(owner);
    const teamVar = `TEAM_${i}_ID`;
    const appVar = `APP_${i}_ID`;
    const subVar = `SUB_${i}_ID`;

    lines.push(
      `${teamVar}=$(curl -s -X POST "${portalApiUrl}/teams" \\`,
      `  -H "Authorization: Bearer $${ownerTokenVar}" -H "Content-Type: application/json" \\`,
      `  -d '${JSON.stringify({ name: teamName })}' | jq -r .id)`,
      `${appVar}=$(curl -s -X POST "${portalApiUrl}/teams/$${teamVar}/apps" \\`,
      `  -H "Authorization: Bearer $${ownerTokenVar}" -H "Content-Type: application/json" \\`,
      `  -d '${JSON.stringify({ name: appName })}' | jq -r .id)`,
      `${subVar}=$(curl -s -X POST "${portalApiUrl}/apps/$${appVar}/subscriptions" \\`,
      `  -H "Authorization: Bearer $${ownerTokenVar}" -H "Content-Type: application/json" \\`,
      `  -d '${JSON.stringify({ apiProductId })}' | jq -r .id)`,
      `curl -s -X POST "${portalApiUrl}/subscriptions/$${subVar}/approve" \\`,
      '  -H "Authorization: Bearer $ADMIN_TOKEN"',
    );
  });
  lines.push('```');

  return lines.join('\n') + '\n';
}

/**
 * Mirrors PortalDemoDataFeature#cleanup(), a no-op: the seeded teams/apps live in the Portal's own
 * store and go with the dev-portal addon, so there is nothing for the lab to remove itself.
 * @param {object} _cfg - resolved feature config (unused).
 * @returns {string} always empty
 */
export function cleanup(_cfg) {
  return '';
}
