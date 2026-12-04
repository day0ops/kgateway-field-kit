import yaml from 'js-yaml';
import { AuthJwtLocalFeature } from './index.js';

const DEFAULT_INSTANCE_NAME = 'auth-jwt-local';
const BASE64URL = "openssl base64 -A | tr '+/' '-_' | tr -d '='";
// Stands in for the shell-expanded JWK Set in the rendered heredoc; yaml.dump never quotes it.
const JWKS_TOKEN = '__JWKS__';

/**
 * Renders the same flow `AuthJwtLocalFeature#deploy()` runs, as commands a reader with only
 * `kubectl`, `openssl`, and `xxd` can follow: create the signing-key Secret if it doesn't exist,
 * derive its public JWK Set, apply the EnterpriseKgatewayTrafficPolicy (built by the same
 * `buildTrafficPolicy()` deploy() uses), then mint a test JWT into `$TOKEN`. Every private-key
 * read happens live, at the reader's shell; no key material is ever rendered.
 * @param {object} cfg - resolved feature config (namespace, instanceName, targetRouteName).
 * @returns {string} markdown
 */
export function generate(cfg) {
  const name = cfg.instanceName || DEFAULT_INSTANCE_NAME;
  const namespace = cfg.namespace || 'kgateway-system';
  const secretName = AuthJwtLocalFeature.secretNameFor(name);
  const pemPath = `/tmp/${secretName}.pem`;
  const readKey = `kubectl get secret ${secretName} -n ${namespace} -o jsonpath='{.data.privateKey}' | base64 -d`;

  const policy = AuthJwtLocalFeature.buildTrafficPolicy({
    name,
    namespace,
    targetRouteName: cfg.targetRouteName,
    jwksKey: JWKS_TOKEN,
  });
  const policyYaml = yaml
    .dump(policy, { lineWidth: -1, indent: 2 })
    .trim()
    .replace(JWKS_TOKEN, "'${JWKS}'");

  return [
    `Protect \`${cfg.targetRouteName}\` with kgateway's local-JWKS JWT verification. Tokens are signed by an RSA key this cluster keeps in a Secret and never shares outside it; the key is created once and never rotated, so a token minted below stays valid for its full lifetime.`,
    '',
    'Create the signing key, unless the Secret already exists:',
    '',
    '```bash',
    `if ! kubectl get secret ${secretName} -n ${namespace} >/dev/null 2>&1; then`,
    `  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out ${pemPath}`,
    `  kubectl create secret generic ${secretName} -n ${namespace} --from-file=privateKey=${pemPath}`,
    `  rm -f ${pemPath}`,
    'fi',
    '```',
    '',
    'Derive the public JWK Set from the key and apply the policy (`e` is `AQAB`, the 65537 exponent `openssl genpkey` uses):',
    '',
    '```bash',
    `N=$(${readKey} | openssl rsa -noout -modulus | cut -d= -f2 | xxd -r -p | ${BASE64URL})`,
    `JWKS="{\\"keys\\":[{\\"kty\\":\\"RSA\\",\\"n\\":\\"\${N}\\",\\"e\\":\\"AQAB\\",\\"alg\\":\\"RS256\\",\\"use\\":\\"sig\\",\\"kid\\":\\"${AuthJwtLocalFeature.KEY_ID}\\"}]}"`,
    'kubectl apply -f - <<EOF',
    policyYaml,
    'EOF',
    '```',
    '',
    "Mint a test JWT signed by the cluster's own key into `$TOKEN` (the private key is read live from the Secret and never printed):",
    '',
    '```bash',
    `${readKey} > ${pemPath}`,
    `HEADER=$(printf '{"alg":"RS256","typ":"JWT","kid":"${AuthJwtLocalFeature.KEY_ID}"}' | ${BASE64URL})`,
    `PAYLOAD=$(printf '{"iss":"${AuthJwtLocalFeature.ISSUER}","sub":"demo-user","exp":%s}' $(($(date +%s) + 3600)) | ${BASE64URL})`,
    `SIGNATURE=$(printf '%s.%s' "$HEADER" "$PAYLOAD" | openssl dgst -sha256 -sign ${pemPath} | ${BASE64URL})`,
    'export TOKEN="$HEADER.$PAYLOAD.$SIGNATURE"',
    `rm -f ${pemPath}`,
    '```',
    '',
  ].join('\n');
}

/**
 * Renders the commands removing what this feature applied, mirroring AuthJwtLocalFeature#cleanup()
 * in features/auth-jwt-local/index.js: the TrafficPolicy, then its signing-key Secret.
 * @param {object} cfg - resolved feature config (namespace, instanceName).
 * @returns {string} markdown
 */
export function cleanup(cfg) {
  const name = cfg.instanceName || DEFAULT_INSTANCE_NAME;
  const namespace = cfg.namespace || 'kgateway-system';
  const secretName = AuthJwtLocalFeature.secretNameFor(name);

  return [
    '```bash',
    `kubectl delete EnterpriseKgatewayTrafficPolicy ${name} -n ${namespace} --ignore-not-found=true`,
    `kubectl delete secret ${secretName} -n ${namespace} --ignore-not-found=true`,
    '```',
    '',
  ].join('\n');
}
