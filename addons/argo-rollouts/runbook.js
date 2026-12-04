const ARGO_ROLLOUTS_CHART_VERSION_DEFAULT = '2.43.0';
// Must match ArgoRolloutsFeature's plugin defaults (addons/argo-rollouts/index.js).
const GATEWAY_API_PLUGIN_VERSION_DEFAULT = 'v0.17.0';
const GATEWAY_API_PLUGIN_RELEASES_BASE_URL =
  'https://github.com/argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi/releases/download';

/**
 * Environment variables this addon's real install references, for the runbook's prerequisites
 * section. ArgoRolloutsFeature has no validate() of its own - there are none.
 * @param {object} _cfg - resolved addon config (unused).
 * @returns {Array<{name: string, required: boolean, description: string}>}
 */
export function envVarsFor(_cfg) {
  return [];
}

/**
 * Values this addon contributes to the runbook's exported version/config block.
 * @param {object} cfg - resolved addon config.
 * @returns {Array<{key: string, value: string, group: string}>}
 */
export function envExportsFor(cfg) {
  return [
    {
      key: 'ARGO_ROLLOUTS_VERSION',
      value: cfg.version || ARGO_ROLLOUTS_CHART_VERSION_DEFAULT,
      group: 'versions',
    },
  ];
}

/**
 * Renders the markdown install steps for argo-rollouts, mirroring ArgoRolloutsFeature#deploy()
 * in addons/argo-rollouts/index.js.
 * @param {object} cfg - resolved addon config (namespace, version, gatewayApiPluginVersion).
 * @returns {Promise<string>}
 */
export async function generate(cfg) {
  const namespace = cfg.namespace || 'argo-rollouts';
  const gatewayApiPluginVersion = cfg.gatewayApiPluginVersion || GATEWAY_API_PLUGIN_VERSION_DEFAULT;
  const pluginLocation = `${GATEWAY_API_PLUGIN_RELEASES_BASE_URL}/${gatewayApiPluginVersion}/gatewayapi-plugin-linux-amd64`;

  const lines = [
    '### argo-rollouts',
    '',
    'Add the argo Helm repo:',
    '',
    '```bash',
    'helm repo add argo https://argoproj.github.io/argo-helm',
    'helm repo update argo',
    '```',
    '',
    'Install Argo Rollouts, wiring in the Gateway API traffic-router plugin (a raw binary the controller downloads directly at startup, not a container image - the HTTPRoute and its stable/canary backendRefs it patches weights on must already exist):',
    '',
    '```bash',
    `helm upgrade -i argo-rollouts argo/argo-rollouts -n ${namespace} \\`,
    '  --version ${ARGO_ROLLOUTS_VERSION} \\',
    '  --create-namespace --wait --timeout 5m \\',
    `  --set-json 'controller.trafficRouterPlugins=[{"name":"argoproj-labs/gatewayAPI","location":"${pluginLocation}"}]'`,
    '```',
  ];

  return lines.join('\n') + '\n';
}

/**
 * Renders the markdown cleanup steps for argo-rollouts, mirroring ArgoRolloutsFeature#cleanup()
 * in addons/argo-rollouts/index.js.
 * @param {object} cfg - resolved addon config (namespace).
 * @returns {string}
 */
export function cleanup(cfg) {
  const namespace = cfg.namespace || 'argo-rollouts';
  return [
    '### argo-rollouts',
    '',
    '```bash',
    `helm uninstall argo-rollouts -n ${namespace}`,
    '```',
    '',
  ].join('\n');
}
