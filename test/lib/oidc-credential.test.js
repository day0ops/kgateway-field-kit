import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import crypto from 'crypto';
import { CredentialManager } from '../../src/lib/oidc-credential.js';
import { KubernetesHelper } from '../../src/lib/common.js';

describe('CredentialManager local-jwt credentials', () => {
  let originalKubectl;
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const credentials = {
    'tour-jwt': {
      type: 'local-jwt',
      secretName: 'signing-key',
      namespace: 'tour',
      issuer: 'kgw-poc.test',
      keyId: 'k1',
    },
  };

  beforeEach(() => {
    originalKubectl = KubernetesHelper.kubectl;
  });
  afterEach(() => {
    KubernetesHelper.kubectl = originalKubectl;
  });

  test('signs an RS256 token with the key read from the Secret, without any browser login', async () => {
    const reads = [];
    KubernetesHelper.kubectl = async args => {
      reads.push(args.slice(0, 5));
      return { exitCode: 0, stdout: Buffer.from(privateKey).toString('base64') };
    };
    const manager = new CredentialManager(credentials, {
      openBrowser: async () => {
        throw new Error('must not open a browser');
      },
    });

    const token = await manager.getToken('tour-jwt');
    const [header, payload, signature] = token.split('.');

    expect(reads).toEqual([['get', 'secret', 'signing-key', '-n', 'tour']]);
    expect(
      crypto.verify(
        'sha256',
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, 'base64url'),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(header, 'base64url'))).toEqual({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'k1',
    });
    const claims = JSON.parse(Buffer.from(payload, 'base64url'));
    expect(claims.iss).toBe('kgw-poc.test');
    expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
  });

  test('throws a clear error when the signing-key Secret does not exist yet', async () => {
    KubernetesHelper.kubectl = async () => ({ exitCode: 1, stdout: '' });
    await expect(new CredentialManager(credentials).getToken('tour-jwt')).rejects.toThrow(
      /'tour\/signing-key' not found/,
    );
  });
});

describe('CredentialManager.getToken', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('throws for an unknown credential name', async () => {
    const manager = new CredentialManager({});
    await expect(manager.getToken('nobody')).rejects.toThrow(/Unknown credential/);
  });

  test('performs the full loopback flow and returns the access token', async () => {
    let openedUrl = null;
    const manager = new CredentialManager(
      {
        'demo-viewer': {
          issuerUrl: 'https://keycloak.example.com/realms/kgateway-demo',
          clientId: 'skygate',
        },
      },
      {
        openBrowser: async url => {
          openedUrl = url;
          // Simulate the browser completing login by hitting the callback server ourselves.
          const callback = new URL(url).searchParams.get('redirect_uri');
          await fetch(`${callback}?code=test-auth-code`);
        },
      },
    );

    globalThis.fetch = async (url, options) => {
      if (String(url).startsWith('http://127.0.0.1')) {
        // Let the real loopback server handle its own request - re-dispatch via the real fetch.
        return originalFetch(url, options);
      }
      if (String(url).includes('/protocol/openid-connect/token')) {
        const body = options.body;
        expect(body.get('grant_type')).toBe('authorization_code');
        expect(body.get('client_id')).toBe('skygate');
        expect(body.get('code')).toBe('test-auth-code');
        expect(body.get('code_verifier')).toBeTruthy();
        return new Response(JSON.stringify({ access_token: 'real-token' }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const token = await manager.getToken('demo-viewer');

    expect(token).toBe('real-token');
    expect(openedUrl).toContain(
      'https://keycloak.example.com/realms/kgateway-demo/protocol/openid-connect/auth',
    );
    expect(openedUrl).toContain('client_id=skygate');
    expect(openedUrl).toContain('prompt=login');
    expect(openedUrl).toContain('code_challenge=');
    expect(openedUrl).toContain('code_challenge_method=S256');
  });

  test('caches the token - a second call for the same credential does not open the browser again', async () => {
    let openCount = 0;
    const manager = new CredentialManager(
      {
        'demo-viewer': {
          issuerUrl: 'https://keycloak.example.com/realms/kgateway-demo',
          clientId: 'skygate',
        },
      },
      {
        openBrowser: async url => {
          openCount += 1;
          const callback = new URL(url).searchParams.get('redirect_uri');
          await fetch(`${callback}?code=test-auth-code`);
        },
      },
    );
    globalThis.fetch = async (url, options) => {
      if (String(url).startsWith('http://127.0.0.1')) return originalFetch(url, options);
      return new Response(JSON.stringify({ access_token: 'real-token' }), { status: 200 });
    };

    await manager.getToken('demo-viewer');
    await manager.getToken('demo-viewer');

    expect(openCount).toBe(1);
  });

  test('concurrent calls for the same uncached credential share one in-flight login', async () => {
    let openCount = 0;
    const manager = new CredentialManager(
      {
        'demo-viewer': {
          issuerUrl: 'https://keycloak.example.com/realms/kgateway-demo',
          clientId: 'skygate',
        },
      },
      {
        openBrowser: async url => {
          openCount += 1;
          const callback = new URL(url).searchParams.get('redirect_uri');
          await fetch(`${callback}?code=test-auth-code`);
        },
      },
    );
    globalThis.fetch = async (url, options) => {
      if (String(url).startsWith('http://127.0.0.1')) return originalFetch(url, options);
      return new Response(JSON.stringify({ access_token: 'real-token' }), { status: 200 });
    };

    // Fired back-to-back, before either has had a chance to resolve.
    const [tokenA, tokenB] = await Promise.all([
      manager.getToken('demo-viewer'),
      manager.getToken('demo-viewer'),
    ]);

    expect(openCount).toBe(1);
    expect(tokenA).toBe('real-token');
    expect(tokenB).toBe('real-token');
  });

  test('rejects when Keycloak redirects back with an error', async () => {
    const manager = new CredentialManager(
      {
        'demo-viewer': {
          issuerUrl: 'https://keycloak.example.com/realms/kgateway-demo',
          clientId: 'skygate',
        },
      },
      {
        openBrowser: async url => {
          const callback = new URL(url).searchParams.get('redirect_uri');
          await fetch(`${callback}?error=access_denied`);
        },
      },
    );
    globalThis.fetch = originalFetch;

    await expect(manager.getToken('demo-viewer')).rejects.toThrow(/access_denied/);
  });
});
