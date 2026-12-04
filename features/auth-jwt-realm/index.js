import { Feature } from '../../src/lib/feature.js';
import { requireDemoPassword } from '../../src/lib/demo-credentials.js';

const DEFAULT_REALM = 'kgateway-demo';
const DEFAULT_CLIENT_ID = 'skygate';
const DEFAULT_KEYCLOAK_BASE_URL = 'http://keycloak.keycloak.svc.cluster.local:8080';

/**
 * Bootstraps a Keycloak realm and OIDC client via the Admin REST API (direct: true - there is no
 * K8s CRD for this, sub-project B installed raw Keycloak manifests, not the Keycloak Operator).
 */
export class AuthJwtRealmFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.realm = config.realm || DEFAULT_REALM;
    this.clientId = config.clientId || DEFAULT_CLIENT_ID;
    this.keycloakBaseUrl = config.keycloakBaseUrl || DEFAULT_KEYCLOAK_BASE_URL;
    this.redirectUris = config.redirectUris || ['http://127.0.0.1:*'];
    this.webOrigins = config.webOrigins || null;
    this.groups = config.groups || null;
    this.users = config.users || null;
    this.adminUsername = process.env.KEYCLOAK_ADMIN_USERNAME;
    this.adminPassword = process.env.KEYCLOAK_ADMIN_PASSWORD;
    this.demoViewerPassword =
      config.demoViewerPassword || process.env.WALKTHROUGH_DEMO_VIEWER_PASSWORD || 'demo-viewer-pw';
    this.demoAdminPassword =
      config.demoAdminPassword || process.env.WALKTHROUGH_DEMO_ADMIN_PASSWORD || 'demo-admin-pw';
  }

  /** @throws {Error} listing every missing required environment variable */
  validate() {
    const missing = [
      !this.adminUsername && 'KEYCLOAK_ADMIN_USERNAME',
      !this.adminPassword && 'KEYCLOAK_ADMIN_PASSWORD',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new Error(
        `auth-jwt-realm requires the following environment variable(s) to be set: ${missing.join(', ')}.`,
      );
    }
    return true;
  }

  /**
   * Obtains an admin access token from Keycloak's master realm via the password grant.
   * @throws {Error} if the token request fails
   */
  async getAdminToken() {
    const response = await fetch(
      `${this.keycloakBaseUrl}/realms/master/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'password',
          client_id: 'admin-cli',
          username: this.adminUsername,
          password: this.adminPassword,
        }),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Failed to obtain Keycloak admin token: ${response.status} ${await response.text()}`,
      );
    }
    const data = await response.json();
    return data.access_token;
  }

  /** Creates the realm, tolerating a 409 (already exists) as success. @throws {Error} on any other non-OK response */
  async createRealm(token) {
    const response = await fetch(`${this.keycloakBaseUrl}/admin/realms`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ realm: this.realm, enabled: true }),
    });
    if (!response.ok && response.status !== 409) {
      throw new Error(
        `Failed to create realm '${this.realm}': ${response.status} ${await response.text()}`,
      );
    }
  }

  /**
   * Creates the OIDC client. On a 409 (already exists), updates it via PUT instead, so a config
   * change (e.g. a new redirectUri) still converges on a re-run. `post.logout.redirect.uris: '+'`
   * tells Keycloak to validate a logout's `post_logout_redirect_uri` against `redirectUris`
   * (Keycloak's own admin-console default for new clients) rather than rejecting it outright.
   * @throws {Error} on a creation failure (non-409), or if the follow-up update fails
   */
  async createClient(token) {
    const body = {
      clientId: this.clientId,
      publicClient: true,
      directAccessGrantsEnabled: true,
      standardFlowEnabled: true,
      redirectUris: this.redirectUris,
      attributes: { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': '+' },
      ...(this.webOrigins ? { webOrigins: this.webOrigins } : {}),
    };
    const response = await fetch(`${this.keycloakBaseUrl}/admin/realms/${this.realm}/clients`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok && response.status !== 409) {
      throw new Error(
        `Failed to create client '${this.clientId}': ${response.status} ${await response.text()}`,
      );
    }
    if (response.status !== 409) return;

    const internalId = await this.getClientInternalId(token);
    const updateResponse = await fetch(
      `${this.keycloakBaseUrl}/admin/realms/${this.realm}/clients/${internalId}`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    if (!updateResponse.ok) {
      throw new Error(
        `Failed to update client '${this.clientId}': ${updateResponse.status} ${await updateResponse.text()}`,
      );
    }
  }

  /** Creates a realm role, tolerating a 409 (already exists) as success. @throws {Error} on any other non-OK response */
  async createRealmRole(token, roleName) {
    const response = await fetch(`${this.keycloakBaseUrl}/admin/realms/${this.realm}/roles`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: roleName }),
    });
    if (!response.ok && response.status !== 409) {
      throw new Error(
        `Failed to create role '${roleName}': ${response.status} ${await response.text()}`,
      );
    }
  }

  /** Looks up a realm role's representation (id + name), which the role-mappings endpoint
   * needs instead of just the name. @throws {Error} if not found */
  async getRealmRole(token, roleName) {
    const response = await fetch(
      `${this.keycloakBaseUrl}/admin/realms/${this.realm}/roles/${roleName}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!response.ok) {
      throw new Error(
        `Failed to look up role '${roleName}': ${response.status} ${await response.text()}`,
      );
    }
    return await response.json();
  }

  /** Assigns a realm role to a user. Keycloak's /users POST and PUT silently ignore a
   * `realmRoles` field in the request body (confirmed: it's never actually mapped) - this
   * dedicated role-mappings endpoint is the only way to make the assignment take effect.
   * Idempotent: re-assigning an already-held role is a no-op, not an error.
   * @throws {Error} on a non-OK response */
  async assignRealmRole(token, userId, role) {
    const response = await fetch(
      `${this.keycloakBaseUrl}/admin/realms/${this.realm}/users/${userId}/role-mappings/realm`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify([role]),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Failed to assign role '${role.name}' to user '${userId}': ${response.status} ${await response.text()}`,
      );
    }
  }

  /** Looks up the client's internal UUID, which protocol-mapper endpoints need instead of its clientId. @throws {Error} if not found */
  async getClientInternalId(token) {
    const response = await fetch(
      `${this.keycloakBaseUrl}/admin/realms/${this.realm}/clients?clientId=${this.clientId}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!response.ok) {
      throw new Error(
        `Failed to look up client '${this.clientId}': ${response.status} ${await response.text()}`,
      );
    }
    const [client] = await response.json();
    if (!client) throw new Error(`Client '${this.clientId}' not found in realm '${this.realm}'`);
    return client.id;
  }

  /** Creates a realm group, tolerating a 409 (already exists) as success. @throws {Error} on any other non-OK response */
  async createGroup(token, groupName) {
    const response = await fetch(`${this.keycloakBaseUrl}/admin/realms/${this.realm}/groups`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: groupName }),
    });
    if (!response.ok && response.status !== 409) {
      throw new Error(
        `Failed to create group '${groupName}': ${response.status} ${await response.text()}`,
      );
    }
  }

  /** Adds a `groups` claim (the user's group paths) to the client's tokens, tolerating a 409 as success. @throws {Error} on any other non-OK response */
  async createGroupsProtocolMapper(token) {
    const internalId = await this.getClientInternalId(token);
    const response = await fetch(
      `${this.keycloakBaseUrl}/admin/realms/${this.realm}/clients/${internalId}/protocol-mappers/models`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'groups',
          protocol: 'openid-connect',
          protocolMapper: 'oidc-group-membership-mapper',
          config: {
            'claim.name': 'groups',
            'access.token.claim': 'true',
            'id.token.claim': 'true',
            'userinfo.token.claim': 'true',
          },
        }),
      },
    );
    if (!response.ok && response.status !== 409) {
      throw new Error(
        `Failed to create groups protocol mapper: ${response.status} ${await response.text()}`,
      );
    }
  }

  /**
   * Creates a user (tolerating a 409 as success), looks it up by username to get its id,
   * updates its profile, assigns `realmRoles` via the dedicated role-mappings endpoint if
   * given, then sets a permanent password. `groups` (names, sent as Keycloak group paths) are
   * sent in the create/update body only if given, so a re-run never clears the membership of
   * a user that doesn't specify any.
   *
   * The profile update runs even when the user already existed (the POST above returned
   * 409), so re-running this converges an already-created user too: Keycloak's default user
   * profile requires email/firstName/lastName, and a user missing them gets stuck on an
   * "update account info" prompt on first login instead of reaching the app.
   *
   * `realmRoles` can't be assigned by sending it in this POST/PUT body - Keycloak silently
   * ignores a `realmRoles` field on both, so it has to go through role-mappings explicitly.
   * @throws {Error} if creation fails (non-409), the user can't be found afterward, the
   *   profile update fails, a role lookup/assignment fails, or the password reset fails
   */
  async createUser(token, { username, password, email, firstName, lastName, realmRoles, groups }) {
    const body = { username, enabled: true, email, emailVerified: true, firstName, lastName };
    if (groups) body.groups = groups.map(g => `/${g}`);

    const response = await fetch(`${this.keycloakBaseUrl}/admin/realms/${this.realm}/users`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok && response.status !== 409) {
      throw new Error(
        `Failed to create user '${username}': ${response.status} ${await response.text()}`,
      );
    }

    const lookup = await fetch(
      `${this.keycloakBaseUrl}/admin/realms/${this.realm}/users?username=${username}&exact=true`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const [user] = await lookup.json();
    if (!user) throw new Error(`User '${username}' not found after creation`);

    const updateResponse = await fetch(
      `${this.keycloakBaseUrl}/admin/realms/${this.realm}/users/${user.id}`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    if (!updateResponse.ok) {
      throw new Error(
        `Failed to update user '${username}': ${updateResponse.status} ${await updateResponse.text()}`,
      );
    }

    if (realmRoles) {
      for (const roleName of realmRoles) {
        const role = await this.getRealmRole(token, roleName);
        await this.assignRealmRole(token, user.id, role);
      }
    }

    const resetResponse = await fetch(
      `${this.keycloakBaseUrl}/admin/realms/${this.realm}/users/${user.id}/reset-password`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'password', value: password, temporary: false }),
      },
    );
    if (!resetResponse.ok) {
      throw new Error(
        `Failed to set password for user '${username}': ${resetResponse.status} ${await resetResponse.text()}`,
      );
    }
  }

  async deploy() {
    this.log(`Bootstrapping Keycloak realm '${this.realm}'...`, 'info');
    const sharedPassword = this.users ? requireDemoPassword() : null;
    const token = await this.getAdminToken();
    await this.createRealm(token);
    await this.createClient(token);

    if (this.groups?.length) {
      await this.createGroupsProtocolMapper(token);
      for (const g of this.groups) await this.createGroup(token, g);
    }

    if (this.users) {
      for (const u of this.users) {
        await this.createUser(token, { ...u, password: sharedPassword });
      }
    } else {
      await this.createRealmRole(token, 'demo-admin');
      await this.createUser(token, {
        username: 'demo-viewer',
        password: this.demoViewerPassword,
        email: 'demo-viewer@kgateway.demo',
        firstName: 'Demo',
        lastName: 'Viewer',
      });
      await this.createUser(token, {
        username: 'demo-admin',
        password: this.demoAdminPassword,
        email: 'demo-admin@kgateway.demo',
        firstName: 'Demo',
        lastName: 'Admin',
        realmRoles: ['demo-admin'],
      });
    }
    this.log(`Keycloak realm '${this.realm}' ready`, 'success');
  }

  /** Deletes the realm, tolerating a 404 (already gone) so cleanup is safe to re-run. @throws {Error} on any other non-OK response */
  async cleanup() {
    this.log(`Removing Keycloak realm '${this.realm}'...`, 'info');
    const token = await this.getAdminToken();
    const response = await fetch(`${this.keycloakBaseUrl}/admin/realms/${this.realm}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(
        `Failed to remove realm '${this.realm}': ${response.status} ${await response.text()}`,
      );
    }
    this.log(`Keycloak realm '${this.realm}' removed`, 'success');
  }
}
