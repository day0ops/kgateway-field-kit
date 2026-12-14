import yaml from 'js-yaml';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

const ARGOCD_CHART_VERSION_DEFAULT = '10.20.12';
// Must match ArgoCdFeature's ARGOCD_GATEWAY_NAME (addons/argocd/index.js).
const ARGOCD_GATEWAY_NAME = 'argocd-gateway';

function dumpYaml(resource) {
  return yaml.dump(resource, { lineWidth: -1, indent: 2 }).trimEnd();
}

/**
 * Environment variables this addon's real install references, for the runbook's prerequisites
 * section. Mirrors ArgoCdFeature#validate() in addons/argocd/index.js.
 * @param {object} _cfg - resolved addon config (unused).
 * @returns {Array<{name: string, required: boolean, description: string}>}
 */
export function envVarsFor(_cfg) {
  return [
    { name: 'ARGOCD_ADMIN_PASSWORD', required: true, description: 'ArgoCD admin login password' },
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
      key: 'ARGOCD_VERSION',
      value: cfg.version || ARGOCD_CHART_VERSION_DEFAULT,
      group: 'versions',
    },
  ];
}

/**
 * Renders the markdown install steps for argocd, mirroring ArgoCdFeature#deploy() in
 * addons/argocd/index.js - except buildApplicationSet()'s output, which is deliberately never
 * rendered: the kgw-usecases ApplicationSet is GitOps machinery that watches a git repo the
 * customer running this runbook has neither a clone of nor a GITHUB_TOKEN for.
 * @param {object} cfg - resolved addon config (namespace, version, hostname).
 * @returns {Promise<string>}
 */
export async function generate(cfg) {
  const namespace = cfg.namespace || 'argocd';

  const lines = [
    '### argocd',
    '',
    'Add the argo Helm repo:',
    '',
    '```bash',
    'helm repo add argo https://argoproj.github.io/argo-helm',
    'helm repo update argo',
    '```',
    '',
    // The chart's configs.secret.argocdServerAdminPassword field expects a bcrypt hash, not the
    // plaintext password (see ArgoCdFeature#buildAdminPasswordHelmArgs()) - that hashing is how
    // the chart consumes the password internally, not a step a customer needs to perform by
    // hand, so the value supplied here is the plaintext password itself.
    "Install ArgoCD, setting the admin password (the chart bcrypt-hashes this value itself - pass the plaintext password here, not a hash) and server.insecure (kgateway terminates TLS, so ArgoCD's own server should serve plain HTTP):",
    '',
    '```bash',
    `helm upgrade -i argocd argo/argo-cd -n ${namespace} \\`,
    '  --version ${ARGOCD_VERSION} \\',
    '  --create-namespace \\',
    "  --set-string 'configs.params.server\\.insecure=true' \\",
    '  --set-string configs.secret.argocdServerAdminPassword=${ARGOCD_ADMIN_PASSWORD} \\',
    '  --set-string configs.secret.argocdServerAdminPasswordMtime=$(date -u +%Y-%m-%dT%H:%M:%SZ) \\',
    '  --wait --timeout 5m',
    '```',
  ];

  if (cfg.hostname) {
    const gateway = DedicatedGateway.build({
      name: ARGOCD_GATEWAY_NAME,
      namespace,
      hostname: cfg.hostname,
    });
    const httpRoute = {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'argocd-server', namespace },
      spec: {
        parentRefs: [{ name: ARGOCD_GATEWAY_NAME, namespace }],
        hostnames: [cfg.hostname],
        rules: [{ backendRefs: [{ name: 'argocd-server', namespace, port: 80 }] }],
      },
    };

    lines.push(
      '',
      'Front the ArgoCD server with its own TLS Gateway:',
      '',
      '```yaml',
      dumpYaml(gateway),
      '---',
      dumpYaml(httpRoute),
      '```',
    );
  }

  return lines.join('\n') + '\n';
}

/**
 * Renders the markdown cleanup steps for argocd, mirroring ArgoCdFeature#cleanup() in
 * addons/argocd/index.js - except the kgw-usecases ApplicationSet deletion, omitted for the
 * same reason generate() never renders it (see generate()'s doc comment above).
 * @param {object} cfg - resolved addon config (namespace).
 * @returns {string}
 */
export function cleanup(cfg) {
  const namespace = cfg.namespace || 'argocd';
  return [
    '### argocd',
    '',
    '```bash',
    `kubectl delete httproute argocd-server -n ${namespace} --ignore-not-found=true`,
    `kubectl delete gateway ${ARGOCD_GATEWAY_NAME} -n ${namespace} --ignore-not-found=true`,
    `helm uninstall argocd -n ${namespace}`,
    '```',
    '',
  ].join('\n');
}
