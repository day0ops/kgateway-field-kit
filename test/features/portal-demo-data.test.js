import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { PortalDemoDataFeature } from '../../features/portal-demo-data/index.js';

describe('PortalDemoDataFeature.deploy', () => {
  let originalFetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    process.env.SKYGATE_DEMO_PASSWORD = 'test-password';
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.SKYGATE_DEMO_PASSWORD;
  });

  function baseConfig() {
    return {
      realm: 'kgateway-portal',
      clientId: 'skygate-portal',
      keycloakBaseUrl: 'https://keycloak.example.com',
      portalApiUrl: 'https://portal.example.com/v1',
      adminUsername: 'skygate-admin',
      teams: [
        {
          owner: 'skygate-joe',
          teamName: "Joe's Team",
          appName: 'Flights App',
          apiProductId: 'skygate-flights',
        },
        {
          owner: 'skygate-mike',
          teamName: "Mike's Team",
          appName: 'Lookup App',
          apiProductId: 'skygate-flight-lookup',
        },
      ],
    };
  }

  /**
   * Fake Keycloak + Portal API. `existing` seeds pre-existing teams/apps/subscriptions so
   * idempotency can be exercised; each is returned from the matching GET.
   */
  function installFakeFetch(calls, { teams = [], apps = [], subscriptions = [] } = {}) {
    globalThis.fetch = async (url, options) => {
      const u = String(url);
      calls.push({ url: u, options });
      if (u.endsWith('/protocol/openid-connect/token')) {
        const body = new URLSearchParams(options.body);
        return new Response(JSON.stringify({ access_token: `token-for-${body.get('username')}` }), {
          status: 200,
        });
      }
      if (u.endsWith('/me') && options.method === 'GET')
        return new Response(JSON.stringify({ id: 'user-1' }), { status: 200 });
      if (u.endsWith('/teams') && options.method === 'GET')
        return new Response(JSON.stringify(teams), { status: 200 });
      if (u.endsWith('/teams') && options.method === 'POST') {
        const { name } = JSON.parse(options.body);
        return new Response(JSON.stringify({ id: `team-${name}`, name }), { status: 201 });
      }
      if (u.includes('/subscriptions') && options.method === 'GET')
        return new Response(JSON.stringify(subscriptions), { status: 200 });
      if (u.endsWith('/approve'))
        return new Response(JSON.stringify({ approved: true }), { status: 200 });
      if (u.includes('/subscriptions') && options.method === 'POST') {
        const { apiProductId } = JSON.parse(options.body);
        return new Response(
          JSON.stringify({ id: `sub-${apiProductId}`, apiProductId, approved: false }),
          { status: 201 },
        );
      }
      if (u.includes('/apps') && options.method === 'GET')
        return new Response(JSON.stringify(apps), { status: 200 });
      if (u.includes('/apps') && options.method === 'POST') {
        const { name } = JSON.parse(options.body);
        return new Response(JSON.stringify({ id: `app-${name}`, name }), { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
  }

  const isCreate = (c, segment) =>
    c.url.includes(segment) && c.options.method === 'POST' && !c.url.endsWith('/approve');

  test('creates a team, an app, and a subscription per configured team, then approves each as admin', async () => {
    const calls = [];
    installFakeFetch(calls);

    const feature = new PortalDemoDataFeature('portal-demo-data', baseConfig());
    await feature.deploy();

    const teamCreates = calls.filter(c => c.url.endsWith('/teams') && c.options.method === 'POST');
    expect(teamCreates.map(c => JSON.parse(c.options.body).name)).toEqual([
      "Joe's Team",
      "Mike's Team",
    ]);

    const subCreates = calls.filter(c => isCreate(c, '/subscriptions'));
    expect(subCreates.map(c => JSON.parse(c.options.body).apiProductId)).toEqual([
      'skygate-flights',
      'skygate-flight-lookup',
    ]);

    const approves = calls.filter(c => c.url.endsWith('/approve'));
    expect(approves).toHaveLength(2);
    expect(
      approves.every(c => c.options.headers.Authorization === 'Bearer token-for-skygate-admin'),
    ).toBe(true);

    const joeSubCreate = subCreates.find(
      c => JSON.parse(c.options.body).apiProductId === 'skygate-flights',
    );
    expect(joeSubCreate.options.headers.Authorization).toBe('Bearer token-for-skygate-joe');
    const mikeSubCreate = subCreates.find(
      c => JSON.parse(c.options.body).apiProductId === 'skygate-flight-lookup',
    );
    expect(mikeSubCreate.options.headers.Authorization).toBe('Bearer token-for-skygate-mike');
  });

  test('registers each team owner and the admin via GET /v1/me before creating their team, so Portal has a user record to resolve team membership against', async () => {
    const calls = [];
    installFakeFetch(calls);

    const feature = new PortalDemoDataFeature('portal-demo-data', baseConfig());
    await feature.deploy();

    const meCalls = calls.filter(c => c.url.endsWith('/me') && c.options.method === 'GET');
    expect(meCalls.map(c => c.options.headers.Authorization)).toEqual([
      'Bearer token-for-skygate-joe',
      'Bearer token-for-skygate-mike',
      'Bearer token-for-skygate-admin',
    ]);

    const firstTeamCreateIndex = calls.findIndex(
      c => c.url.endsWith('/teams') && c.options.method === 'POST',
    );
    const joeMeIndex = calls.findIndex(
      c =>
        c.url.endsWith('/me') && c.options.headers.Authorization === 'Bearer token-for-skygate-joe',
    );
    expect(joeMeIndex).toBeLessThan(firstTeamCreateIndex);
  });

  test('is idempotent: reuses an existing team/app/subscription by name instead of creating duplicates', async () => {
    const calls = [];
    installFakeFetch(calls, {
      teams: [
        { id: 'team-1', name: "Joe's Team" },
        { id: 'team-2', name: "Mike's Team" },
      ],
      apps: [
        { id: 'app-1', name: 'Flights App' },
        { id: 'app-2', name: 'Lookup App' },
      ],
      subscriptions: [
        { id: 'sub-1', apiProductId: 'skygate-flights', approved: false },
        { id: 'sub-2', apiProductId: 'skygate-flight-lookup', approved: false },
      ],
    });

    const feature = new PortalDemoDataFeature('portal-demo-data', baseConfig());
    await feature.deploy();

    const creates = calls.filter(
      c =>
        c.options.method === 'POST' && !c.url.endsWith('/approve') && !c.url.includes('/protocol/'),
    );
    expect(creates).toHaveLength(0);
    expect(calls.filter(c => c.url.endsWith('/approve')).length).toBeGreaterThan(0);
  });

  test('skips approving a subscription that is already approved', async () => {
    const calls = [];
    installFakeFetch(calls, {
      subscriptions: [
        { id: 'sub-1', apiProductId: 'skygate-flights', approved: true },
        { id: 'sub-2', apiProductId: 'skygate-flight-lookup', approved: true },
      ],
    });

    const feature = new PortalDemoDataFeature('portal-demo-data', baseConfig());
    await feature.deploy();

    expect(calls.filter(c => c.url.endsWith('/approve'))).toHaveLength(0);
  });

  test('throws naming the missing password env var before making any fetch call', async () => {
    delete process.env.SKYGATE_DEMO_PASSWORD;
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error('should not be called');
    };
    const feature = new PortalDemoDataFeature('portal-demo-data', baseConfig());
    await expect(feature.deploy()).rejects.toThrow(/SKYGATE_DEMO_PASSWORD/);
    expect(fetchCalled).toBe(false);
  });
});
