import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { AuthJwtRealmFeature } from '../../features/auth-jwt-realm/index.js';

describe('AuthJwtRealmFeature.validate', () => {
  let origUser, origPass;

  beforeEach(() => {
    origUser = process.env.KEYCLOAK_ADMIN_USERNAME;
    origPass = process.env.KEYCLOAK_ADMIN_PASSWORD;
    delete process.env.KEYCLOAK_ADMIN_USERNAME;
    delete process.env.KEYCLOAK_ADMIN_PASSWORD;
  });

  afterEach(() => {
    if (origUser === undefined) delete process.env.KEYCLOAK_ADMIN_USERNAME;
    else process.env.KEYCLOAK_ADMIN_USERNAME = origUser;
    if (origPass === undefined) delete process.env.KEYCLOAK_ADMIN_PASSWORD;
    else process.env.KEYCLOAK_ADMIN_PASSWORD = origPass;
  });

  test('throws when Keycloak admin credentials are unset', () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    expect(() => feature.validate()).toThrow(/KEYCLOAK_ADMIN_USERNAME/);
  });

  test('passes when both are set', () => {
    process.env.KEYCLOAK_ADMIN_USERNAME = 'admin';
    process.env.KEYCLOAK_ADMIN_PASSWORD = 'test-password';
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    expect(feature.validate()).toBe(true);
  });
});

describe('AuthJwtRealmFeature defaults', () => {
  test('defaults to the kgateway-demo realm, skygate client, and the known internal Keycloak URL', () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    expect(feature.realm).toBe('kgateway-demo');
    expect(feature.clientId).toBe('skygate');
    expect(feature.keycloakBaseUrl).toBe('http://keycloak.keycloak.svc.cluster.local:8080');
  });

  test('config overrides defaults', () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {
      realm: 'custom-realm',
      clientId: 'custom-client',
    });
    expect(feature.realm).toBe('custom-realm');
    expect(feature.clientId).toBe('custom-client');
  });
});

describe('AuthJwtRealmFeature.deploy / cleanup', () => {
  let origFetch;
  let calls;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_USERNAME = 'admin';
    process.env.KEYCLOAK_ADMIN_PASSWORD = 'test-password';
    calls = [];
    origFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      calls.push({
        url: String(url),
        method: options?.method || 'GET',
        headers: options?.headers || {},
        body: options?.body,
      });
      if (String(url).includes('/protocol/openid-connect/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-token' }), { status: 200 });
      }
      if (String(url).includes('/users?username=')) {
        const username = new URL(String(url)).searchParams.get('username');
        return new Response(JSON.stringify([{ id: `${username}-id` }]), { status: 200 });
      }
      return new Response('{}', { status: options?.method === 'POST' ? 201 : 200 });
    };
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    delete process.env.KEYCLOAK_ADMIN_USERNAME;
    delete process.env.KEYCLOAK_ADMIN_PASSWORD;
  });

  test('deploy obtains a token, then creates the realm, then the client, in order', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await feature.deploy();
    const paths = calls.map(c => c.url);
    expect(paths[0]).toContain('/realms/master/protocol/openid-connect/token');
    const tokenBody = calls[0].body;
    expect(tokenBody.get('grant_type')).toBe('password');
    expect(tokenBody.get('client_id')).toBe('admin-cli');
    expect(tokenBody.get('username')).toBe('admin');
    expect(tokenBody.get('password')).toBe('test-password');

    expect(paths[1]).toContain('/admin/realms');
    expect(calls[1].method).toBe('POST');
    expect(calls[1].headers.Authorization).toBe('Bearer fake-token');
    expect(calls[1].headers['Content-Type']).toBe('application/json');

    expect(paths[2]).toContain('/admin/realms/kgateway-demo/clients');
    expect(calls[2].method).toBe('POST');
    expect(calls[2].headers.Authorization).toBe('Bearer fake-token');
    expect(calls[2].headers['Content-Type']).toBe('application/json');
  });

  test('createClient includes a loopback redirect URI and PKCE', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await feature.deploy();
    const clientCall = calls.find(c => c.url.includes('/clients'));
    const body = JSON.parse(clientCall.body);
    expect(body.redirectUris).toEqual(['http://127.0.0.1:*']);
    expect(body.attributes['pkce.code.challenge.method']).toBe('S256');
  });

  test('createClient uses the default loopback redirectUris and omits webOrigins when not configured', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await feature.deploy();
    const body = JSON.parse(calls.find(c => c.url.includes('/clients')).body);
    expect(body.redirectUris).toEqual(['http://127.0.0.1:*']);
    expect(body.webOrigins).toBeUndefined();
  });

  test('createClient uses configured redirectUris and webOrigins when provided', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {
      redirectUris: ['https://portal.example.com/callback'],
      webOrigins: ['https://portal.example.com'],
    });
    await feature.deploy();
    const body = JSON.parse(calls.find(c => c.url.includes('/clients')).body);
    expect(body.redirectUris).toEqual(['https://portal.example.com/callback']);
    expect(body.webOrigins).toEqual(['https://portal.example.com']);
  });

  test('createClient sets post.logout.redirect.uris to "+" so post-logout redirects reuse redirectUris', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await feature.deploy();
    const body = JSON.parse(calls.find(c => c.url.includes('/clients')).body);
    expect(body.attributes['post.logout.redirect.uris']).toBe('+');
  });

  test('createClient updates an already-existing client via PUT, so a config change (e.g. a new redirectUri) still applies', async () => {
    globalThis.fetch = async (url, options) => {
      const u = String(url);
      calls.push({
        url: u,
        method: options?.method || 'GET',
        headers: options?.headers || {},
        body: options?.body,
      });
      if (u.includes('/protocol/openid-connect/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-token' }), { status: 200 });
      }
      if (u.includes('/clients?clientId=')) {
        return new Response(JSON.stringify([{ id: 'client-internal-id' }]), { status: 200 });
      }
      if (u.endsWith('/clients/client-internal-id') && options?.method === 'PUT') {
        return new Response('{}', { status: 204 });
      }
      if (u.endsWith('/clients') && options?.method === 'POST') {
        return new Response('{"error":"already exists"}', { status: 409 });
      }
      if (u.includes('/users?username=')) {
        const username = new URL(u).searchParams.get('username');
        return new Response(JSON.stringify([{ id: `${username}-id` }]), { status: 200 });
      }
      return new Response('{}', { status: options?.method === 'POST' ? 201 : 200 });
    };
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {
      redirectUris: ['https://portal.example.com/callback', 'https://portal.example.com/logout'],
    });
    await expect(feature.deploy()).resolves.toBeUndefined();

    const update = calls.find(
      c => c.url.endsWith('/clients/client-internal-id') && c.method === 'PUT',
    );
    expect(update).toBeDefined();
    const body = JSON.parse(update.body);
    expect(body.redirectUris).toEqual([
      'https://portal.example.com/callback',
      'https://portal.example.com/logout',
    ]);
    expect(body.attributes['post.logout.redirect.uris']).toBe('+');
  });

  test('deploy creates the demo-admin role and both demo users with passwords', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await feature.deploy();

    const roleCall = calls.find(c => c.url.endsWith('/roles'));
    expect(JSON.parse(roleCall.body)).toEqual({ name: 'demo-admin' });

    const viewerUserCall = calls.find(
      c => c.url.endsWith('/users') && JSON.parse(c.body).username === 'demo-viewer',
    );
    expect(JSON.parse(viewerUserCall.body).realmRoles).toBeUndefined();

    // realmRoles is never sent in the user create/update body - Keycloak silently ignores it
    // there; the dedicated role-mappings endpoint (tested separately below) is what assigns it.
    const adminUserCall = calls.find(
      c => c.url.endsWith('/users') && JSON.parse(c.body).username === 'demo-admin',
    );
    expect(JSON.parse(adminUserCall.body).realmRoles).toBeUndefined();

    const resetCalls = calls.filter(c => c.url.includes('/reset-password'));
    expect(resetCalls).toHaveLength(2);
    expect(JSON.parse(resetCalls[0].body).temporary).toBe(false);
  });

  test('assigns the demo-admin realm role via the dedicated role-mappings endpoint, not just the user body (Keycloak silently ignores realmRoles in the user create/update body)', async () => {
    globalThis.fetch = async (url, options) => {
      const u = String(url);
      calls.push({
        url: u,
        method: options?.method || 'GET',
        headers: options?.headers || {},
        body: options?.body,
      });
      if (u.includes('/protocol/openid-connect/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-token' }), { status: 200 });
      }
      if (u.endsWith('/users?username=' + 'demo-admin' + '&exact=true')) {
        return new Response(JSON.stringify([{ id: 'demo-admin-id' }]), { status: 200 });
      }
      if (u.includes('/users?username=')) {
        const username = new URL(u).searchParams.get('username');
        return new Response(JSON.stringify([{ id: `${username}-id` }]), { status: 200 });
      }
      if (u.endsWith('/roles/demo-admin') && (options?.method || 'GET') === 'GET') {
        return new Response(JSON.stringify({ id: 'demo-admin-role-id', name: 'demo-admin' }), {
          status: 200,
        });
      }
      if (u.endsWith('/users/demo-admin-id/role-mappings/realm') && options?.method === 'POST') {
        return new Response('{}', { status: 204 });
      }
      return new Response('{}', { status: options?.method === 'POST' ? 201 : 200 });
    };

    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await feature.deploy();

    const roleLookup = calls.find(c => c.url.endsWith('/roles/demo-admin') && c.method === 'GET');
    expect(roleLookup).toBeDefined();

    const assignCall = calls.find(
      c => c.url.endsWith('/users/demo-admin-id/role-mappings/realm') && c.method === 'POST',
    );
    expect(assignCall).toBeDefined();
    expect(JSON.parse(assignCall.body)).toEqual([{ id: 'demo-admin-role-id', name: 'demo-admin' }]);

    const viewerAssignCall = calls.find(
      c => c.url.endsWith('/role-mappings/realm') && c.url.includes('demo-viewer'),
    );
    expect(viewerAssignCall).toBeUndefined();
  });

  test('deploy sets email/firstName/lastName on both demo users, so Keycloak never prompts for them at login', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await feature.deploy();

    const viewerUserCall = calls.find(
      c => c.url.endsWith('/users') && JSON.parse(c.body).username === 'demo-viewer',
    );
    expect(JSON.parse(viewerUserCall.body)).toMatchObject({
      email: 'demo-viewer@kgateway.demo',
      emailVerified: true,
      firstName: 'Demo',
      lastName: 'Viewer',
    });

    const adminUserCall = calls.find(
      c => c.url.endsWith('/users') && JSON.parse(c.body).username === 'demo-admin',
    );
    expect(JSON.parse(adminUserCall.body)).toMatchObject({
      email: 'demo-admin@kgateway.demo',
      emailVerified: true,
      firstName: 'Demo',
      lastName: 'Admin',
    });
  });

  test('re-applies the profile (email/firstName/lastName) via a PUT, even for an already-existing user', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await feature.deploy();

    const updateCalls = calls.filter(
      c => c.url.endsWith('/users/demo-viewer-id') && c.method === 'PUT',
    );
    expect(updateCalls).toHaveLength(1);
    expect(JSON.parse(updateCalls[0].body)).toMatchObject({ email: 'demo-viewer@kgateway.demo' });
  });

  test('deploy rejects when the profile update request fails with a non-OK status', async () => {
    globalThis.fetch = async (url, options) => {
      if (String(url).includes('/protocol/openid-connect/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-token' }), { status: 200 });
      }
      if (String(url).includes('/users?username=')) {
        const username = new URL(String(url)).searchParams.get('username');
        return new Response(JSON.stringify([{ id: `${username}-id` }]), { status: 200 });
      }
      if (String(url).includes('/users/') && options?.method === 'PUT') {
        return new Response('Internal Server Error', { status: 500 });
      }
      return new Response('{}', { status: options?.method === 'POST' ? 201 : 200 });
    };
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await expect(feature.deploy()).rejects.toThrow(/Failed to update user 'demo-viewer': 500/);
  });

  test('deploy treats a 409 (already exists) as success, not an error', async () => {
    globalThis.fetch = async (url, options) => {
      if (String(url).includes('/protocol/openid-connect/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-token' }), { status: 200 });
      }
      if (String(url).includes('/users?username=')) {
        const username = new URL(String(url)).searchParams.get('username');
        return new Response(JSON.stringify([{ id: `${username}-id` }]), { status: 200 });
      }
      if (String(url).includes('/reset-password')) {
        return new Response('{}', { status: 204 });
      }
      if (String(url).includes('/users/') && options?.method === 'PUT') {
        return new Response('{}', { status: 204 });
      }
      if (String(url).includes('/clients?clientId=')) {
        return new Response(JSON.stringify([{ id: 'client-internal-id' }]), { status: 200 });
      }
      if (String(url).includes('/clients/') && options?.method === 'PUT') {
        return new Response('{}', { status: 204 });
      }
      if (String(url).endsWith('/roles/demo-admin')) {
        return new Response(JSON.stringify({ id: 'demo-admin-role-id', name: 'demo-admin' }), {
          status: 200,
        });
      }
      if (String(url).includes('/role-mappings/realm') && options?.method === 'POST') {
        return new Response('{}', { status: 204 });
      }
      return new Response('{"error":"already exists"}', { status: 409 });
    };
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await expect(feature.deploy()).resolves.toBeUndefined();
  });

  test('deploy rejects when the reset-password request fails with a non-OK status', async () => {
    globalThis.fetch = async (url, options) => {
      if (String(url).includes('/protocol/openid-connect/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-token' }), { status: 200 });
      }
      if (String(url).includes('/users?username=')) {
        const username = new URL(String(url)).searchParams.get('username');
        return new Response(JSON.stringify([{ id: `${username}-id` }]), { status: 200 });
      }
      if (String(url).includes('/reset-password')) {
        return new Response('Internal Server Error', { status: 500 });
      }
      return new Response('{}', { status: options?.method === 'POST' ? 201 : 200 });
    };
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await expect(feature.deploy()).rejects.toThrow(
      /Failed to set password for user 'demo-viewer': 500/,
    );
  });

  test('cleanup obtains a token then DELETEs the realm', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await feature.cleanup();
    const last = calls[calls.length - 1];
    expect(last.url).toContain('/admin/realms/kgateway-demo');
    expect(last.method).toBe('DELETE');
    expect(last.headers.Authorization).toBe('Bearer fake-token');
  });

  test('cleanup treats a 404 (already gone) as success, not an error', async () => {
    globalThis.fetch = async (url, _options) => {
      if (String(url).includes('/protocol/openid-connect/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-token' }), { status: 200 });
      }
      return new Response('{"error":"not found"}', { status: 404 });
    };
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await expect(feature.cleanup()).resolves.toBeUndefined();
  });

  test('cleanup rejects when the DELETE request fails with a non-404 error', async () => {
    globalThis.fetch = async (url, _options) => {
      if (String(url).includes('/protocol/openid-connect/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-token' }), { status: 200 });
      }
      return new Response('Internal Server Error', { status: 500 });
    };
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await expect(feature.cleanup()).rejects.toThrow(/Failed to remove realm 'kgateway-demo': 500/);
  });
});

function mockKeycloak(calls) {
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options?.method || 'GET', body: options?.body });
    if (String(url).includes('/protocol/openid-connect/token')) {
      return new Response(JSON.stringify({ access_token: 'fake-token' }), { status: 200 });
    }
    if (String(url).includes('/clients?clientId=')) {
      return new Response(JSON.stringify([{ id: 'client-uuid' }]), { status: 200 });
    }
    if (String(url).includes('/users?username=')) {
      const username = new URL(String(url)).searchParams.get('username');
      return new Response(JSON.stringify([{ id: `${username}-id` }]), { status: 200 });
    }
    return new Response('{}', { status: options?.method === 'POST' ? 201 : 200 });
  };
}

describe('AuthJwtRealmFeature groups', () => {
  let origFetch;
  let calls;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_USERNAME = 'admin';
    process.env.KEYCLOAK_ADMIN_PASSWORD = 'test-password';
    calls = [];
    origFetch = globalThis.fetch;
    mockKeycloak(calls);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    delete process.env.KEYCLOAK_ADMIN_USERNAME;
    delete process.env.KEYCLOAK_ADMIN_PASSWORD;
  });

  test('creates no groups or protocol mapper when config.groups is omitted', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await feature.deploy();
    expect(calls.some(c => c.url.endsWith('/groups'))).toBe(false);
    expect(calls.some(c => c.url.includes('/protocol-mappers/models'))).toBe(false);
  });

  test('creates each configured group and the groups protocol mapper exactly once', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {
      realm: 'kgateway-portal',
      clientId: 'skygate-portal',
      groups: ['admin', 'users'],
    });
    await feature.deploy();

    const groupBodies = calls
      .filter(c => c.url.endsWith('/admin/realms/kgateway-portal/groups') && c.method === 'POST')
      .map(c => JSON.parse(c.body));
    expect(groupBodies).toEqual([{ name: 'admin' }, { name: 'users' }]);

    const mapperCalls = calls.filter(
      c =>
        c.url.endsWith(
          '/admin/realms/kgateway-portal/clients/client-uuid/protocol-mappers/models',
        ) && c.method === 'POST',
    );
    expect(mapperCalls).toHaveLength(1);
    expect(JSON.parse(mapperCalls[0].body)).toMatchObject({
      protocolMapper: 'oidc-group-membership-mapper',
      config: { 'claim.name': 'groups' },
    });
  });
});

describe('AuthJwtRealmFeature.deploy with config.users', () => {
  let origFetch;
  let calls;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_USERNAME = 'admin';
    process.env.KEYCLOAK_ADMIN_PASSWORD = 'test-password';
    process.env.SKYGATE_DEMO_PASSWORD = 'test-password';
    calls = [];
    origFetch = globalThis.fetch;
    mockKeycloak(calls);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    delete process.env.KEYCLOAK_ADMIN_USERNAME;
    delete process.env.KEYCLOAK_ADMIN_PASSWORD;
    delete process.env.SKYGATE_DEMO_PASSWORD;
  });

  test('creates exactly the configured users, not demo-viewer/demo-admin, with their own groups and the shared password', async () => {
    process.env.SKYGATE_DEMO_PASSWORD = 'shared-demo-pw';
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {
      realm: 'kgateway-portal',
      clientId: 'skygate-portal',
      users: [
        {
          username: 'skygate-admin',
          email: 'skygate-admin@skygate.demo',
          firstName: 'Skygate',
          lastName: 'Admin',
          groups: ['admin'],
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
    await feature.deploy();

    const userBodies = calls
      .filter(c => c.url.endsWith('/users') && c.method === 'POST')
      .map(c => JSON.parse(c.body));
    expect(userBodies.map(b => b.username)).toEqual(['skygate-admin', 'skygate-joe']);
    expect(userBodies[0].groups).toEqual(['/admin']);
    expect(userBodies[1].groups).toEqual(['/users']);

    const resets = calls.filter(c => c.url.includes('/reset-password'));
    expect(resets).toHaveLength(2);
    expect(resets.every(c => JSON.parse(c.body).value === 'shared-demo-pw')).toBe(true);
    expect(calls.some(c => c.body && /demo-viewer|demo-admin/.test(String(c.body)))).toBe(false);
  });

  test('throws naming the missing password env var before making any Keycloak request', async () => {
    delete process.env.SKYGATE_DEMO_PASSWORD;
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {
      realm: 'kgateway-portal',
      clientId: 'skygate-portal',
      users: [
        {
          username: 'skygate-admin',
          email: 'a@b.com',
          firstName: 'A',
          lastName: 'B',
          groups: ['admin'],
        },
      ],
    });
    await expect(feature.deploy()).rejects.toThrow(/SKYGATE_DEMO_PASSWORD/);
    expect(calls).toHaveLength(0);
  });

  test('omitting config.users still creates demo-viewer and demo-admin exactly as before', async () => {
    const feature = new AuthJwtRealmFeature('auth-jwt-realm', {});
    await feature.deploy();
    const bodies = calls
      .filter(c => c.url.endsWith('/users') && c.method === 'POST')
      .map(c => JSON.parse(c.body));
    expect(bodies.map(b => b.username)).toEqual(['demo-viewer', 'demo-admin']);
    expect(bodies.every(b => b.groups === undefined)).toBe(true);
  });
});
