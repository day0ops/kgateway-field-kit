// Must match ExternalDnsFeature's cloudflareApiTokenSecretName (addons/external-dns/index.js).
const CLOUDFLARE_API_TOKEN_SECRET_NAME = 'external-dns-cloudflare-api-token';

/**
 * Environment variables this addon's real install references, for the runbook's prerequisites section.
 * @param {object} cfg - resolved addon config (`provider`).
 * @returns {Array<{name: string, required: boolean, description: string}>}
 */
export function envVarsFor(cfg) {
  if (cfg.provider === 'cloudflare') {
    return [
      {
        name: 'CLOUDFLARE_API_TOKEN',
        required: true,
        description: 'Cloudflare API token for managing DNS records',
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
  return [{ key: 'EXTERNAL_DNS_VERSION', value: cfg.version, group: 'versions' }];
}

/**
 * Renders the markdown install steps for external-dns, mirroring ExternalDnsFeature#deploy()
 * in addons/external-dns/index.js. Never embeds a literal secret value - credentials are
 * always rendered as ${ENV_VAR_NAME} placeholders.
 * @param {object} cfg - resolved addon config (namespace, version, provider, domainFilter, txtOwnerId, region, proxied).
 * @returns {Promise<string>}
 */
export async function generate(cfg) {
  const namespace = cfg.namespace || 'external-dns';
  const provider = cfg.provider || 'route53';
  const txtOwnerId = cfg.txtOwnerId || 'kgateway-field-kit';

  const lines = ['### external-dns', ''];

  if (provider === 'cloudflare') {
    lines.push("Create the Cloudflare API token secret external-dns's provider plugin reads from:");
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

  lines.push('Add the external-dns Helm repo and install:');
  lines.push('');
  lines.push('```bash');
  lines.push('helm repo add external-dns https://kubernetes-sigs.github.io/external-dns/');
  lines.push('helm repo update external-dns');
  lines.push('');
  lines.push(`helm upgrade -i external-dns external-dns/external-dns -n ${namespace} \\`);
  lines.push('  --version ${EXTERNAL_DNS_VERSION} \\');
  lines.push('  --create-namespace --wait \\');
  lines.push(`  --set domainFilters[0]=${cfg.domainFilter} \\`);
  lines.push(`  --set txtOwnerId=${txtOwnerId} \\`);
  lines.push('  --set policy=sync \\');
  lines.push('  --set sources[0]=service \\');
  lines.push('  --set sources[1]=ingress \\');
  lines.push(`  --set provider.name=${provider} \\`);

  if (provider === 'cloudflare') {
    lines.push('  --set env[0].name=CF_API_TOKEN \\');
    lines.push(`  --set env[0].valueFrom.secretKeyRef.name=${CLOUDFLARE_API_TOKEN_SECRET_NAME} \\`);
    lines.push('  --set env[0].valueFrom.secretKeyRef.key=api-token \\');
    // --cloudflare-proxied is a negatable switch (--[no-]cloudflare-proxied), not a
    // --flag=value option - only pass it when enabling, matching the binary's own default.
    if (cfg.proxied === true) {
      lines.push('  --set extraArgs[0]=--cloudflare-proxied \\');
    }
  } else {
    lines.push(`  --set aws.region=${cfg.region || 'us-east-1'} \\`);
  }
  // Drop the trailing continuation backslash from the last --set line.
  lines[lines.length - 1] = lines[lines.length - 1].replace(/ \\$/, '');
  lines.push('```');

  return lines.join('\n') + '\n';
}

/**
 * Renders the markdown cleanup steps for external-dns, mirroring ExternalDnsFeature#cleanup()
 * in addons/external-dns/index.js.
 * @param {object} cfg - resolved addon config (namespace).
 * @returns {string}
 */
export function cleanup(cfg) {
  const namespace = cfg.namespace || 'external-dns';
  return [
    '### external-dns',
    '',
    '```bash',
    `helm uninstall external-dns -n ${namespace}`,
    `kubectl delete secret ${CLOUDFLARE_API_TOKEN_SECRET_NAME} -n ${namespace} --ignore-not-found=true`,
    '```',
    '',
  ].join('\n');
}
