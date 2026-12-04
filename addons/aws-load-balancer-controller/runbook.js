/**
 * Environment variables this addon's real install references, for the runbook's prerequisites section.
 * clusterName/serviceAccountRoleArn come from profile config, not the environment, so there are none.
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
  return [{ key: 'AWS_LOAD_BALANCER_CONTROLLER_VERSION', value: cfg.version, group: 'versions' }];
}

/**
 * Renders the markdown install steps for aws-load-balancer-controller, mirroring
 * AwsLoadBalancerControllerFeature#deploy() in addons/aws-load-balancer-controller/index.js.
 * @param {object} cfg - resolved addon config (namespace, version, clusterName, serviceAccountRoleArn).
 * @returns {Promise<string>}
 */
export async function generate(cfg) {
  const namespace = cfg.namespace || 'kube-system';

  const lines = [
    '### aws-load-balancer-controller',
    '',
    'Add the eks-charts Helm repo and install, using the dedicated IRSA role:',
    '',
    '```bash',
    'helm repo add eks https://aws.github.io/eks-charts',
    'helm repo update eks',
    '',
    `helm upgrade -i aws-load-balancer-controller eks/aws-load-balancer-controller -n ${namespace} \\`,
    '  --version ${AWS_LOAD_BALANCER_CONTROLLER_VERSION} \\',
    `  --set clusterName=${cfg.clusterName} \\`,
    '  --set serviceAccount.create=true \\',
    '  --set serviceAccount.name=aws-load-balancer-controller \\',
    `  --set "serviceAccount.annotations.eks\\\\.amazonaws\\\\.com/role-arn=${cfg.serviceAccountRoleArn}" \\`,
    '  --wait --timeout 5m',
    '```',
  ];

  return lines.join('\n') + '\n';
}

/**
 * Renders the markdown cleanup steps for aws-load-balancer-controller, mirroring
 * AwsLoadBalancerControllerFeature#cleanup() in addons/aws-load-balancer-controller/index.js.
 * @param {object} cfg - resolved addon config (namespace).
 * @returns {string}
 */
export function cleanup(cfg) {
  const namespace = cfg.namespace || 'kube-system';
  return [
    '### aws-load-balancer-controller',
    '',
    '```bash',
    `helm uninstall aws-load-balancer-controller -n ${namespace}`,
    '```',
    '',
  ].join('\n');
}
