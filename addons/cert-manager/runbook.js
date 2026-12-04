import yaml from 'js-yaml';

// Must match CertManagerFeature's cloudflareApiTokenSecretName (addons/cert-manager/index.js).
const CLOUDFLARE_API_TOKEN_SECRET_NAME = 'cert-manager-cloudflare-api-token';

function dumpYaml(resource) {
  return yaml.dump(resource, { lineWidth: -1, indent: 2 }).trimEnd();
}

/**
 * Environment variables this addon's real install references, for the runbook's prerequisites section.
 * @param {object} cfg - resolved addon config (`letsencrypt.enabled`/`letsencrypt.provider`).
 * @returns {Array<{name: string, required: boolean, description: string}>}
 */
export function envVarsFor(cfg) {
  if (cfg.letsencrypt?.enabled && cfg.letsencrypt?.provider === 'cloudflare') {
    return [
      {
        name: 'CLOUDFLARE_API_TOKEN',
        required: true,
        description: 'Cloudflare API token for DNS-01 challenges',
      },
    ];
  }
  return [];
}

/**
 * Values this addon contributes to the runbook's exported version/config block.
 * @param {object} cfg - resolved addon config.
 * @returns {Array<{key: string, value: string, group: string}>}
 */
export function envExportsFor(cfg) {
  return [{ key: 'CERT_MANAGER_VERSION', value: cfg.version, group: 'versions' }];
}

/**
 * Renders the markdown install steps for cert-manager, mirroring CertManagerFeature#deploy()
 * in addons/cert-manager/index.js. Never embeds a literal secret value - credentials are
 * always rendered as ${ENV_VAR_NAME} placeholders.
 * @param {object} cfg - resolved addon config (namespace, version, letsencrypt.*).
 * @returns {Promise<string>}
 */
export async function generate(cfg) {
  const namespace = cfg.namespace || 'cert-manager';

  const lines = [
    '### cert-manager',
    '',
    'Install the CRDs and add the jetstack Helm repo:',
    '',
    '```bash',
    'kubectl apply -f https://github.com/cert-manager/cert-manager/releases/download/v${CERT_MANAGER_VERSION}/cert-manager.crds.yaml',
    'helm repo add jetstack https://charts.jetstack.io',
    'helm repo update jetstack',
    '```',
    '',
    'Install cert-manager (CRDs managed above, gateway API support enabled so the gateway-shim controller auto-issues Certificates for Gateway listeners annotated with cert-manager.io/cluster-issuer):',
    '',
    '```bash',
    `helm upgrade -i cert-manager jetstack/cert-manager -n ${namespace} \\`,
    '  --version ${CERT_MANAGER_VERSION} \\',
    '  --create-namespace \\',
    '  --set crds.enabled=false \\',
    '  --set config.gatewayAPI.enabled=true \\',
    '  --wait --timeout 5m',
    '```',
    '',
    'Create the self-signed ClusterIssuer used for local/dev certificates:',
    '',
    '```yaml',
    dumpYaml({
      apiVersion: 'cert-manager.io/v1',
      kind: 'ClusterIssuer',
      metadata: { name: 'selfsigned-issuer' },
      spec: { selfSigned: {} },
    }),
    '```',
  ];

  // Matches CertManagerFeature#deploy()'s own gate: deploy() creates no DNS-01 issuer
  // at all when letsencrypt.enabled is true but no email was configured.
  if (cfg.letsencrypt?.enabled && cfg.letsencrypt?.email) {
    const provider = cfg.letsencrypt.provider || 'route53';
    const staging = cfg.letsencrypt.staging !== false;
    const email = cfg.letsencrypt.email;
    const acmeServer = staging
      ? 'https://acme-staging-v02.api.letsencrypt.org/directory'
      : 'https://acme-v02.api.letsencrypt.org/directory';

    lines.push('');
    if (provider === 'cloudflare') {
      lines.push("Create the Cloudflare API token secret cert-manager's DNS-01 solver reads from:");
      lines.push('');
      lines.push('```bash');
      lines.push(
        `kubectl create secret generic ${CLOUDFLARE_API_TOKEN_SECRET_NAME} -n ${namespace} \\`,
      );
      lines.push('  --from-literal=api-token=${CLOUDFLARE_API_TOKEN} \\');
      lines.push('  --dry-run=client -o yaml | kubectl apply -f -');
      lines.push('```');
      lines.push('');
    }

    lines.push("Create the Let's Encrypt DNS-01 ClusterIssuer:");
    lines.push('');
    const dns01 =
      provider === 'cloudflare'
        ? {
            cloudflare: {
              apiTokenSecretRef: { name: CLOUDFLARE_API_TOKEN_SECRET_NAME, key: 'api-token' },
            },
          }
        : { route53: { region: cfg.letsencrypt.region || 'us-east-1' } };
    lines.push('```yaml');
    lines.push(
      dumpYaml({
        apiVersion: 'cert-manager.io/v1',
        kind: 'ClusterIssuer',
        metadata: {
          name: 'letsencrypt-dns',
          labels: { 'app.kubernetes.io/managed-by': 'kgateway-field-kit' },
        },
        spec: {
          acme: {
            server: acmeServer,
            email,
            privateKeySecretRef: { name: 'letsencrypt-dns' },
            solvers: [{ dns01 }],
          },
        },
      }),
    );
    lines.push('```');
  }

  return lines.join('\n') + '\n';
}

/**
 * Renders the markdown cleanup steps for cert-manager, mirroring CertManagerFeature#cleanup()
 * in addons/cert-manager/index.js.
 * @param {object} cfg - resolved addon config (namespace).
 * @returns {string}
 */
export function cleanup(cfg) {
  const namespace = cfg.namespace || 'cert-manager';
  return [
    '### cert-manager',
    '',
    '```bash',
    `helm uninstall cert-manager -n ${namespace}`,
    'kubectl delete clusterissuer selfsigned-issuer letsencrypt-dns --ignore-not-found=true',
    `kubectl delete secret ${CLOUDFLARE_API_TOKEN_SECRET_NAME} -n ${namespace} --ignore-not-found=true`,
    '```',
    '',
  ].join('\n');
}
