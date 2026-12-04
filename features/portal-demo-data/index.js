import { Feature } from '../../src/lib/feature.js';
import { requireDemoPassword } from '../../src/lib/demo-credentials.js';

const DEFAULT_KEYCLOAK_BASE_URL = 'http://keycloak.keycloak.svc.cluster.local:8080';

/**
 * Seeds the Developer Portal with demo Team/App/Subscription data by driving the Portal's own
 * /v1 REST API as logged-in demo users (never as the Keycloak admin) - teams, apps, and
 * subscriptions have no CRD; they only exist once a real user creates them through this API
 * (the same one the frontend itself calls), which is why this is a `postSync: true` feature
 * rather than a GitOps-rendered resource.
 */
export class PortalDemoDataFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.realm = config.realm;
    this.clientId = config.clientId;
    this.keycloakBaseUrl = config.keycloakBaseUrl || DEFAULT_KEYCLOAK_BASE_URL;
    this.portalApiUrl = config.portalApiUrl;
    this.adminUsername = config.adminUsername;
    this.teams = config.teams || [];
  }

  /** Logs in via Keycloak's password grant (the client already has directAccessGrantsEnabled).
   * @throws {Error} naming the missing env var if the shared demo password isn't set */
  async getUserToken(username) {
    const password = requireDemoPassword();
    const response = await fetch(
      `${this.keycloakBaseUrl}/realms/${this.realm}/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'password',
          client_id: this.clientId,
          username,
          password,
        }),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Failed to log in as '${username}': ${response.status} ${await response.text()}`,
      );
    }
    return (await response.json()).access_token;
  }

  authHeaders(token) {
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  }

  /** GETs /v1/me, which creates the Portal's own user record for this identity on first access.
   * Team membership (auto-granted to a team's creator) resolves against that record, so this
   * must run before a user's first team/app call or the Portal can't resolve them as a member.
   * @throws {Error} on a non-OK response */
  async registerUser(token) {
    const response = await fetch(`${this.portalApiUrl}/me`, {
      method: 'GET',
      headers: this.authHeaders(token),
    });
    if (!response.ok)
      throw new Error(`Failed to register user: ${response.status} ${await response.text()}`);
  }

  /** GETs a Portal API list endpoint. @throws {Error} on a non-OK response */
  async list(token, path) {
    const response = await fetch(`${this.portalApiUrl}${path}`, {
      method: 'GET',
      headers: this.authHeaders(token),
    });
    if (!response.ok)
      throw new Error(`Failed to list '${path}': ${response.status} ${await response.text()}`);
    return await response.json();
  }

  async findOrCreateTeam(token, teamName) {
    const existing = (await this.list(token, '/teams')).find(t => t.name === teamName);
    if (existing) return existing.id;

    const response = await fetch(`${this.portalApiUrl}/teams`, {
      method: 'POST',
      headers: this.authHeaders(token),
      body: JSON.stringify({ name: teamName }),
    });
    if (!response.ok)
      throw new Error(
        `Failed to create team '${teamName}': ${response.status} ${await response.text()}`,
      );
    return (await response.json()).id;
  }

  async findOrCreateApp(token, teamId, appName) {
    const existing = (await this.list(token, `/teams/${teamId}/apps`)).find(
      a => a.name === appName,
    );
    if (existing) return existing.id;

    const response = await fetch(`${this.portalApiUrl}/teams/${teamId}/apps`, {
      method: 'POST',
      headers: this.authHeaders(token),
      body: JSON.stringify({ name: appName }),
    });
    if (!response.ok)
      throw new Error(
        `Failed to create app '${appName}': ${response.status} ${await response.text()}`,
      );
    return (await response.json()).id;
  }

  /** @returns {Promise<{id: string, approved: boolean}>} */
  async findOrCreateSubscription(token, appId, apiProductId) {
    const existing = (await this.list(token, `/apps/${appId}/subscriptions`)).find(
      s => s.apiProductId === apiProductId,
    );
    if (existing) return existing;

    const response = await fetch(`${this.portalApiUrl}/apps/${appId}/subscriptions`, {
      method: 'POST',
      headers: this.authHeaders(token),
      body: JSON.stringify({ apiProductId }),
    });
    if (!response.ok) {
      throw new Error(
        `Failed to subscribe app '${appId}' to '${apiProductId}': ${response.status} ${await response.text()}`,
      );
    }
    return await response.json();
  }

  async approveSubscription(adminToken, subscriptionId) {
    const response = await fetch(`${this.portalApiUrl}/subscriptions/${subscriptionId}/approve`, {
      method: 'POST',
      headers: this.authHeaders(adminToken),
    });
    if (!response.ok) {
      throw new Error(
        `Failed to approve subscription '${subscriptionId}': ${response.status} ${await response.text()}`,
      );
    }
  }

  async deploy() {
    this.log('Seeding Portal teams/apps/subscriptions...', 'info');
    const ownerTokens = new Map();
    for (const { owner } of this.teams) {
      if (!ownerTokens.has(owner)) {
        const token = await this.getUserToken(owner);
        await this.registerUser(token);
        ownerTokens.set(owner, token);
      }
    }
    const adminToken = await this.getUserToken(this.adminUsername);
    await this.registerUser(adminToken);

    for (const { owner, teamName, appName, apiProductId } of this.teams) {
      const ownerToken = ownerTokens.get(owner);
      const teamId = await this.findOrCreateTeam(ownerToken, teamName);
      const appId = await this.findOrCreateApp(ownerToken, teamId, appName);
      const subscription = await this.findOrCreateSubscription(ownerToken, appId, apiProductId);
      if (!subscription.approved) {
        await this.approveSubscription(adminToken, subscription.id);
      }
    }
    this.log('Portal demo data seeded', 'success');
  }

  /** No-op: leftover demo teams/apps in the Portal's own database don't block a re-deploy, and
   * aren't worth the extra lookups-by-name needed to find and delete them safely. */
  async cleanup() {}
}
