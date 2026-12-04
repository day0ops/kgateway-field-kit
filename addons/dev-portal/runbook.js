import yaml from 'js-yaml';
import { FeatureManager } from '../../src/lib/feature.js';

const PORTAL_CHART_VERSION_DEFAULT = '2.4.0';
const PORTAL_OCI_REGISTRY_DEFAULT =
  'oci://us-docker.pkg.dev/solo-public/enterprise-kgateway/charts';
// Must match DevPortalFeature's naming constants (addons/dev-portal/index.js).
const PORTAL_CR_NAME = 'dev-portal';
const PORTAL_PARAMETERS_NAME = `${PORTAL_CR_NAME}-params`;
const PORTAL_WEB_SERVICE_NAME = `portal-${PORTAL_CR_NAME}`;
const KEYCLOAK_SERVICE_NAMESPACE = 'keycloak';
const KEYCLOAK_SERVICE_NAME = 'keycloak';
const KEYCLOAK_SERVICE_PORT = 8080;

function dumpYaml(resource) {
  return yaml.dump(resource, { lineWidth: -1, indent: 2 }).trimEnd();
}

/**
 * Environment variables this addon's real install references, for the runbook's prerequisites
 * section. DevPortalFeature has no validate() of its own - the ENTERPRISE_KGATEWAY_LICENSE it
 * passes to Helm is declared once, by the install section covering kgateway itself.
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
      key: 'DEV_PORTAL_VERSION',
      value: cfg.version || PORTAL_CHART_VERSION_DEFAULT,
      group: 'versions',
    },
  ];
}

/** Same PortalParameters as DevPortalFeature#buildPortalParameters(). */
function buildPortalParameters(namespace, cfg) {
  return {
    apiVersion: 'portal.solo.io/v1alpha1',
    kind: 'PortalParameters',
    metadata: { name: PORTAL_PARAMETERS_NAME, namespace },
    spec: cfg.idpServerURL ? { idpServerURL: cfg.idpServerURL } : {},
  };
}

/** Same Portal as DevPortalFeature#buildPortal() - wildcard apiProductRefs, any use case can publish into it. */
function buildPortal(namespace) {
  return {
    apiVersion: 'portal.solo.io/v1alpha1',
    kind: 'Portal',
    metadata: { name: PORTAL_CR_NAME, namespace },
    spec: {
      parametersRef: { name: PORTAL_PARAMETERS_NAME },
      visibility: { public: true },
      apiProductRefs: [{ name: '*', namespace: '*' }],
    },
  };
}

/** Same HTTPRoute as DevPortalFeature#buildHttpRoute() - fronts the portal's web server on the shared demo Gateway. */
function buildHttpRoute(namespace, hostname) {
  const gatewayRef = FeatureManager.getGatewayRef();
  return {
    apiVersion: 'gateway.networking.k8s.io/v1',
    kind: 'HTTPRoute',
    metadata: { name: 'portal', namespace },
    spec: {
      parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
      hostnames: hostname ? [hostname] : undefined,
      rules: [
        {
          matches: [{ path: { type: 'PathPrefix', value: '/v1' } }],
          backendRefs: [{ name: PORTAL_WEB_SERVICE_NAME, namespace, port: 8080 }],
        },
      ],
    },
  };
}

/** Same GatewayExtension as DevPortalFeature#buildJwtGatewayExtension(). */
function buildJwtGatewayExtension(namespace, keycloakRealmUrl) {
  return {
    apiVersion: 'gateway.kgateway.dev/v1alpha1',
    kind: 'GatewayExtension',
    metadata: { name: 'dev-portal-jwt-keycloak', namespace },
    spec: {
      jwt: {
        validationMode: 'AllowMissing',
        providers: [
          {
            name: 'keycloak',
            issuer: keycloakRealmUrl,
            forwardToken: true,
            jwks: {
              remote: {
                url: `${keycloakRealmUrl}/protocol/openid-connect/certs`,
                backendRef: {
                  name: KEYCLOAK_SERVICE_NAME,
                  namespace: KEYCLOAK_SERVICE_NAMESPACE,
                  port: KEYCLOAK_SERVICE_PORT,
                },
              },
            },
          },
        ],
      },
    },
  };
}

/** Same EnterpriseKgatewayTrafficPolicy as DevPortalFeature#buildJwtTrafficPolicy(). */
function buildJwtTrafficPolicy(namespace) {
  return {
    apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
    kind: 'EnterpriseKgatewayTrafficPolicy',
    metadata: { name: 'dev-portal-jwt', namespace },
    spec: {
      targetRefs: [{ group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'portal' }],
      jwtAuth: { extensionRef: { name: 'dev-portal-jwt-keycloak' } },
    },
  };
}

/** Same ReferenceGrant as DevPortalFeature#buildJwtReferenceGrant() - lives in keycloak's namespace, not this addon's. */
function buildJwtReferenceGrant(namespace) {
  return {
    apiVersion: 'gateway.networking.k8s.io/v1beta1',
    kind: 'ReferenceGrant',
    metadata: { name: 'dev-portal-jwt-keycloak-jwks', namespace: KEYCLOAK_SERVICE_NAMESPACE },
    spec: {
      from: [{ group: 'gateway.kgateway.dev', kind: 'GatewayExtension', namespace }],
      to: [{ group: '', kind: 'Service', name: KEYCLOAK_SERVICE_NAME }],
    },
  };
}

/**
 * Renders the markdown install steps for dev-portal, mirroring DevPortalFeature#deploy() in
 * addons/dev-portal/index.js.
 * @param {object} cfg - resolved addon config (namespace, version, ociRegistry, hostname, keycloakRealmUrl, idpServerURL).
 * @returns {Promise<string>}
 */
export async function generate(cfg) {
  const namespace = cfg.namespace || 'kgateway-system';
  const ociRegistry = cfg.ociRegistry || PORTAL_OCI_REGISTRY_DEFAULT;

  const lines = [
    '### dev-portal',
    '',
    'Install the Dev Portal CRDs:',
    '',
    '```bash',
    `helm upgrade -i portal-crds ${ociRegistry}/portal-crds -n ${namespace} \\`,
    '  --version ${DEV_PORTAL_VERSION}',
    '```',
    '',
    'Install the Dev Portal itself, using the same enterprise kgateway license key configured for the kgateway install:',
    '',
    '```bash',
    `helm upgrade -i portal ${ociRegistry}/portal -n ${namespace} \\`,
    '  --version ${DEV_PORTAL_VERSION} \\',
    '  --set-string licensing.licenseKey=${ENTERPRISE_KGATEWAY_LICENSE} \\',
    '  --wait --timeout 5m',
    '```',
    '',
    'Apply the Portal/PortalParameters resources:',
    '',
    '```yaml',
    dumpYaml(buildPortalParameters(namespace, cfg)),
    '---',
    dumpYaml(buildPortal(namespace)),
    '```',
  ];

  if (cfg.hostname) {
    lines.push(
      '',
      "Expose the portal's `/v1` API on the shared demo Gateway:",
      '',
      '```yaml',
      dumpYaml(buildHttpRoute(namespace, cfg.hostname)),
      '```',
    );

    if (cfg.keycloakRealmUrl) {
      lines.push(
        '',
        'Validate bearer tokens on that route against Keycloak (GatewayExtension/TrafficPolicy, plus the ReferenceGrant authorizing the cross-namespace reference into the keycloak Service):',
        '',
        '```yaml',
        dumpYaml(buildJwtGatewayExtension(namespace, cfg.keycloakRealmUrl)),
        '---',
        dumpYaml(buildJwtTrafficPolicy(namespace)),
        '---',
        dumpYaml(buildJwtReferenceGrant(namespace)),
        '```',
      );
    }
  }

  return lines.join('\n') + '\n';
}

/**
 * Renders the markdown cleanup steps for dev-portal, mirroring DevPortalFeature#cleanup() in
 * addons/dev-portal/index.js.
 * @param {object} cfg - resolved addon config (namespace).
 * @returns {string}
 */
export function cleanup(cfg) {
  const namespace = cfg.namespace || 'kgateway-system';
  return [
    '### dev-portal',
    '',
    '```bash',
    `kubectl delete enterprisekgatewaytrafficpolicy dev-portal-jwt -n ${namespace} --ignore-not-found=true`,
    `kubectl delete gatewayextension dev-portal-jwt-keycloak -n ${namespace} --ignore-not-found=true`,
    `kubectl delete referencegrant dev-portal-jwt-keycloak-jwks -n ${KEYCLOAK_SERVICE_NAMESPACE} --ignore-not-found=true`,
    `kubectl delete httproute portal -n ${namespace} --ignore-not-found=true`,
    `kubectl delete portal ${PORTAL_CR_NAME} -n ${namespace} --ignore-not-found=true`,
    `kubectl delete portalparameters ${PORTAL_PARAMETERS_NAME} -n ${namespace} --ignore-not-found=true`,
    `helm uninstall portal -n ${namespace}`,
    `helm uninstall portal-crds -n ${namespace}`,
    '```',
    '',
  ].join('\n');
}
