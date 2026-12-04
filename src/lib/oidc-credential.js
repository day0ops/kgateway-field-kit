import { createServer } from 'node:http';
import { randomBytes, createHash, sign } from 'node:crypto';
import open from 'open';
import { KubernetesHelper } from './common.js';
import { FeatureManager } from './feature.js';

const CALLBACK_PATH = '/callback';

function base64url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Generates a PKCE verifier/challenge pair (S256). */
function buildPkcePair() {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/**
 * Starts a one-shot local HTTP server on an ephemeral port to catch the OAuth
 * redirect. Resolves once listening with the bound port and a promise that
 * resolves/rejects once the single expected callback request arrives.
 */
function startCallbackServer() {
  let resolveCode, rejectCode;
  const codePromise = new Promise((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // The request handler below can reject this before loginViaBrowser's `await
  // this.openBrowser(...)` returns and attaches its own handler (the browser's
  // request to the callback server resolves before that await does). Mark the
  // promise handled now so Node doesn't report it as an unhandled rejection;
  // the original codePromise reference still carries the rejection for callers.
  codePromise.catch(() => {});

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== CALLBACK_PATH) {
      res.writeHead(404).end();
      return;
    }

    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>Login complete - return to the terminal.</body></html>');
    server.close();

    if (error) rejectCode(new Error(`OIDC login failed: ${error}`));
    else resolveCode(code);
  });

  return new Promise((resolveListen, rejectListen) => {
    server.on('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      resolveListen({ port: server.address().port, codePromise });
    });
  });
}

const LOCAL_JWT_LIFETIME_SECONDS = 3600;

/**
 * Resolves named credentials into bearer tokens, caching one token per credential name for the
 * process lifetime so a credential used across multiple steps/screens is acquired once. An OIDC
 * credential logs in via the loopback-redirect Authorization Code + PKCE flow; a `local-jwt`
 * credential signs a token itself with an RSA key read live from a cluster Secret.
 */
export class CredentialManager {
  /**
   * @param {object} credentials - `{ [name]: { issuerUrl, clientId } }`, or for a locally signed
   *   token `{ [name]: { type: 'local-jwt', secretName, namespace?, issuer, keyId } }` where the
   *   Secret holds a PEM private key under `data.privateKey`
   */
  constructor(credentials = {}, { openBrowser = open } = {}) {
    this.credentials = credentials;
    this.tokens = new Map();
    this.openBrowser = openBrowser;
  }

  /**
   * @returns {Promise<string>} the cached or newly-acquired access token for the named credential.
   * Concurrent calls for the same uncached name share one in-flight login attempt rather than
   * each opening their own browser tab and loopback listener.
   */
  async getToken(name) {
    if (this.tokens.has(name)) return this.tokens.get(name);
    if (this.pending?.has(name)) return this.pending.get(name);

    const credential = this.credentials[name];
    if (!credential) {
      throw new Error(`Unknown credential '${name}'`);
    }

    this.pending ??= new Map();
    const acquire =
      credential.type === 'local-jwt'
        ? this.mintLocalJwt(credential)
        : this.loginViaBrowser(credential);
    const promise = acquire
      .then(token => {
        this.tokens.set(name, token);
        this.pending.delete(name);
        return token;
      })
      .catch(error => {
        this.pending.delete(name);
        throw error;
      });
    this.pending.set(name, promise);
    return promise;
  }

  /**
   * Signs an RS256 JWT with the private key in a cluster Secret - the same token the runbook's
   * `openssl` minting commands produce. The key is read live and never cached or logged.
   * @returns {Promise<string>} the compact JWT
   * @throws {Error} if the Secret can't be read or holds no `privateKey`
   */
  async mintLocalJwt({
    secretName,
    namespace = FeatureManager.getDefaultNamespace(),
    issuer,
    keyId,
  }) {
    const result = await KubernetesHelper.kubectl(
      [
        'get',
        'secret',
        secretName,
        '-n',
        namespace,
        '-o',
        'jsonpath={.data.privateKey}',
        '--request-timeout=10s',
      ],
      { ignoreError: true, timeout: 15000 },
    );
    if (result?.exitCode !== 0 || !result.stdout) {
      throw new Error(
        `Signing-key Secret '${namespace}/${secretName}' not found - apply the screen that creates it first`,
      );
    }
    const encode = value => base64url(Buffer.from(JSON.stringify(value)));
    const header = encode({ alg: 'RS256', typ: 'JWT', kid: keyId });
    const payload = encode({
      iss: issuer,
      sub: 'demo-user',
      exp: Math.floor(Date.now() / 1000) + LOCAL_JWT_LIFETIME_SECONDS,
    });
    const privateKey = Buffer.from(result.stdout, 'base64').toString('utf8');
    const signature = base64url(sign('sha256', Buffer.from(`${header}.${payload}`), privateKey));
    return `${header}.${payload}.${signature}`;
  }

  /**
   * Runs one full Authorization Code + PKCE loopback login. `prompt=login` forces
   * Keycloak to show a fresh login form even if a different credential's SSO
   * session is still active in the browser, so switching identities mid-walkthrough
   * doesn't silently reuse the wrong one.
   */
  async loginViaBrowser({ issuerUrl, clientId }) {
    const { port, codePromise } = await startCallbackServer();
    const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
    const { verifier, challenge } = buildPkcePair();

    const authUrl = new URL(`${issuerUrl}/protocol/openid-connect/auth`);
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'openid');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('prompt', 'login');

    await this.openBrowser(authUrl.toString());
    const code = await codePromise;

    const tokenResponse = await fetch(`${issuerUrl}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
      }),
    });
    if (!tokenResponse.ok) {
      throw new Error(
        `Failed to exchange OIDC code for a token: ${tokenResponse.status} ${await tokenResponse.text()}`,
      );
    }
    const data = await tokenResponse.json();
    return data.access_token;
  }
}
