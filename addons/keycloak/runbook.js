import { readFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = join(__dirname, 'config');

const KEYCLOAK_IMAGE_DEFAULT =
  'australia-southeast1-docker.pkg.dev/field-engineering-apac/kasunt/keycloak:26.8.2';
const POSTGRES_VERSION_DEFAULT = '18.7-alpine';
const KEYCLOAK_GATEWAY_NAME = 'keycloak-gateway';

/**
 * Environment variables this addon's real install references, for the runbook's prerequisites
 * section. Mirrors KeycloakFeature#validate() in addons/keycloak/index.js - all four required.
 * @param {object} _cfg - resolved addon config (unused).
 * @returns {Array<{name: string, required: boolean, description: string}>}
 */
export function envVarsFor(_cfg) {
  return [
    {
      name: 'KEYCLOAK_ADMIN_USERNAME',
      required: true,
      description: 'Keycloak bootstrap admin username',
    },
    {
      name: 'KEYCLOAK_ADMIN_PASSWORD',
      required: true,
      description: 'Keycloak bootstrap admin password',
    },
    {
      name: 'KEYCLOAK_POSTGRES_USER',
      required: true,
      description: 'Postgres user backing Keycloak',
    },
    {
      name: 'KEYCLOAK_POSTGRES_PASSWORD',
      required: true,
      description: 'Postgres password backing Keycloak',
    },
  ];
}

/**
 * Values this addon contributes to the runbook's exported version/config block.
 * @param {object} cfg - resolved addon config.
 * @returns {Array<{key: string, value: string, group: string}>}
 */
export function envExportsFor(cfg) {
  return [
    {
      key: 'KEYCLOAK_IMAGE',
      value: cfg.keycloakImage || KEYCLOAK_IMAGE_DEFAULT,
      group: 'versions',
    },
    {
      key: 'KEYCLOAK_POSTGRES_VERSION',
      value: cfg.postgresVersion || POSTGRES_VERSION_DEFAULT,
      group: 'versions',
    },
  ];
}

/**
 * Same `{{VAR}}` -> value map as KeycloakFeature#templateVars(), except the four
 * credential-derived keys resolve to `${KEYCLOAK_*}` shell placeholders instead of live
 * process.env values - this sidecar must never embed a real credential in its output.
 */
function templateVars(cfg, namespace) {
  return {
    NAMESPACE: namespace,
    POSTGRES_USER: '${KEYCLOAK_POSTGRES_USER}',
    POSTGRES_PASSWORD: '${KEYCLOAK_POSTGRES_PASSWORD}',
    POSTGRES_VERSION: '${KEYCLOAK_POSTGRES_VERSION}',
    ADMIN_USERNAME: '${KEYCLOAK_ADMIN_USERNAME}',
    ADMIN_PASSWORD: '${KEYCLOAK_ADMIN_PASSWORD}',
    KEYCLOAK_IMAGE: '${KEYCLOAK_IMAGE}',
    KC_HOSTNAME: cfg.hostname ? `https://${cfg.hostname}` : '',
  };
}

/** Same `{{VAR}}` regex substitution as KeycloakFeature#applyTemplate(), reading from this
 * addon's own config/ directory (resolved relative to this file, not applyTemplate's caller). */
async function renderTemplate(filename, vars) {
  const raw = await readFile(join(CONFIG_DIR, filename), 'utf8');
  return raw.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (vars[key] === undefined)
      throw new Error(`Unknown template variable: {{${key}}} in ${filename}`);
    return vars[key];
  });
}

/**
 * Renders the markdown install steps for keycloak, mirroring KeycloakFeature#deploy() in
 * addons/keycloak/index.js. Reads the same manifest templates applyTemplate() reads and performs
 * the identical {{VAR}} substitution, but the four credential vars always resolve to
 * ${KEYCLOAK_*} placeholders - never the live process.env values KeycloakFeature itself embeds
 * into the manifests it actually applies to the cluster.
 * @param {object} cfg - resolved addon config (namespace, keycloakImage, postgresVersion, hostname).
 * @returns {Promise<string>}
 */
export async function generate(cfg) {
  const namespace = cfg.namespace || 'keycloak';
  const vars = templateVars(cfg, namespace);

  const postgresYaml = await renderTemplate('postgres.yaml', vars);
  const keycloakYaml = await renderTemplate('keycloak.yaml', vars);

  const lines = [
    '### keycloak',
    '',
    'Apply the Postgres manifests (Secret/PVC/Service/Deployment):',
    '',
    '```yaml',
    postgresYaml.trim(),
    '```',
    '',
    'Wait for the postgres Deployment to become ready, then apply the Keycloak manifests (Secret/Service/Deployment):',
    '',
    '```yaml',
    keycloakYaml.trim(),
    '```',
  ];

  if (cfg.hostname) {
    const gateway = DedicatedGateway.build({
      name: KEYCLOAK_GATEWAY_NAME,
      namespace,
      hostname: cfg.hostname,
    });
    const httpRoute = {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'keycloak', namespace },
      spec: {
        parentRefs: [{ name: KEYCLOAK_GATEWAY_NAME, namespace }],
        hostnames: [cfg.hostname],
        rules: [{ backendRefs: [{ name: 'keycloak', namespace, port: 8080 }] }],
      },
    };

    lines.push(
      '',
      'Front Keycloak with its own TLS Gateway, so the hosted login page is reachable for the OIDC loopback flow:',
      '',
      '```yaml',
      yaml.dump(gateway, { lineWidth: -1, indent: 2 }).trimEnd(),
      '---',
      yaml.dump(httpRoute, { lineWidth: -1, indent: 2 }).trimEnd(),
      '```',
    );
  }

  return lines.join('\n') + '\n';
}

/**
 * Renders the markdown cleanup steps for keycloak, mirroring KeycloakFeature#cleanup() in
 * addons/keycloak/index.js.
 * @param {object} cfg - resolved addon config (namespace).
 * @returns {string}
 */
export function cleanup(cfg) {
  const namespace = cfg.namespace || 'keycloak';
  return [
    '### keycloak',
    '',
    '```bash',
    `kubectl delete namespace ${namespace} --ignore-not-found=true`,
    '```',
    '',
  ].join('\n');
}
