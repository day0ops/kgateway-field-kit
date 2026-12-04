import crypto from 'crypto';
import { Feature } from '../../src/lib/feature.js';
import { KubernetesHelper } from '../../src/lib/common.js';

const PROVIDER_NAME = 'tour';

/**
 * Protects a route with kgateway's local-JWKS JWT verification (entJWT) - tokens are signed by
 * an RSA key this cluster generates for itself and keeps in a Secret, never shared with (or
 * issued by) anything outside it. The signing key is created once and read back on every later
 * deploy(), never regenerated, so a token minted against today's key stays valid through any
 * later redeploy. A dry run never generates or renders a key at all.
 */
export class AuthJwtLocalFeature extends Feature {
  static ISSUER = 'kgw-poc.test';
  static KEY_ID = 'auth-jwt-local';
  static JWKS_KEY_PLACEHOLDER = '<public JWK Set of the RSA key in the signing-key Secret>';

  /** @returns {string} the Secret holding an instance's signing key */
  static secretNameFor(resourceName) {
    return `${resourceName}-signing-key`;
  }

  constructor(name, config) {
    super(name, config);
    this.resourceName = config.instanceName || name;
    this.targetRouteName = config.targetRouteName;
    this.secretName = AuthJwtLocalFeature.secretNameFor(this.resourceName);
  }

  /** @throws {Error} if config.targetRouteName is missing */
  validate() {
    if (!this.targetRouteName) {
      throw new Error('auth-jwt-local requires config.targetRouteName');
    }
    return true;
  }

  /**
   * Reads this feature's signing-key Secret from the cluster, if it already exists. Runs
   * regardless of dry-run, so a preview of an already-keyed cluster shows the real public JWK Set
   * instead of the placeholder. Bounded the same way
   * `KubernetesHelper.isClusterAccessible()` bounds its own cluster read, so a hung kubectl
   * process (flaky VPN/kubeconfig) can't hang this call - and the live deploy right after it -
   * indefinitely.
   * @returns {Promise<?string>} the existing private key PEM, or null if the Secret doesn't exist
   */
  async readExistingPrivateKeyPem() {
    const result = await KubernetesHelper.kubectl(
      [
        'get',
        'secret',
        this.secretName,
        '-n',
        this.namespace,
        '-o',
        'json',
        '--request-timeout=10s',
      ],
      { ignoreError: true, timeout: 15000 },
    );
    if (result?.exitCode !== 0 || !result.stdout) return null;

    const secret = JSON.parse(result.stdout);
    const encoded = secret?.data?.privateKey;
    return encoded ? Buffer.from(encoded, 'base64').toString('utf8') : null;
  }

  /** Builds the Secret manifest for a freshly generated private key (base64 PEM under `data.privateKey`). */
  buildSecret(privateKeyPem) {
    return {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: this.secretName, namespace: this.namespace },
      type: 'Opaque',
      data: { privateKey: Buffer.from(privateKeyPem).toString('base64') },
    };
  }

  /**
   * Returns the existing signing key's PEM if the Secret already exists, otherwise generates and
   * applies a new RSA keypair. The single read-then-create-if-absent path that guarantees the
   * signing key is never rotated out from under already-minted demo tokens.
   */
  async ensurePrivateKeyPem() {
    const existing = await this.readExistingPrivateKeyPem();
    if (existing) return existing;

    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    await this.applyResource(this.buildSecret(privateKey));
    return privateKey;
  }

  /**
   * Derives the public JWK Set string kgateway's `jwks.local.key` field expects (one RS256 key)
   * from an RSA private key PEM.
   */
  static buildJwksKey(privateKeyPem) {
    const publicKey = crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem));
    const jwk = {
      ...publicKey.export({ format: 'jwk' }),
      alg: 'RS256',
      use: 'sig',
      kid: this.KEY_ID,
    };
    return JSON.stringify({ keys: [jwk] });
  }

  /**
   * Builds the EnterpriseKgatewayTrafficPolicy enforcing JWT validation on `targetRouteName` via
   * kgateway's local-JWKS entJWT provider. Shared by deploy() and runbook.js's generate(), so the
   * rendered doc always matches the resource actually applied.
   */
  static buildTrafficPolicy({ name, namespace, targetRouteName, jwksKey }) {
    return {
      apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
      kind: 'EnterpriseKgatewayTrafficPolicy',
      metadata: { name, namespace },
      spec: {
        targetRefs: [
          { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: targetRouteName },
        ],
        entJWT: {
          beforeExtAuth: {
            providers: {
              [PROVIDER_NAME]: {
                issuer: this.ISSUER,
                tokenSource: { headers: [{ header: 'Authorization', prefix: 'Bearer ' }] },
                jwks: { local: { key: jwksKey } },
              },
            },
          },
        },
      },
    };
  }

  /**
   * A dry run (e.g. the live TUI's "Applied Configuration" preview, rendered right before the
   * real apply) never generates a key: a throwaway keypair shown there would not be the one the
   * live apply then persists and enforces.
   */
  async resolveJwksKey() {
    if (!this.dryRun) return AuthJwtLocalFeature.buildJwksKey(await this.ensurePrivateKeyPem());
    const existing = await this.readExistingPrivateKeyPem();
    return existing
      ? AuthJwtLocalFeature.buildJwksKey(existing)
      : AuthJwtLocalFeature.JWKS_KEY_PLACEHOLDER;
  }

  async deploy() {
    const jwksKey = await this.resolveJwksKey();
    await this.applyResource(
      AuthJwtLocalFeature.buildTrafficPolicy({
        name: this.resourceName,
        namespace: this.namespace,
        targetRouteName: this.targetRouteName,
        jwksKey,
      }),
    );
  }

  async cleanup() {
    await this.deleteResource('EnterpriseKgatewayTrafficPolicy', this.resourceName);
    await this.deleteResource('Secret', this.secretName);
  }
}
