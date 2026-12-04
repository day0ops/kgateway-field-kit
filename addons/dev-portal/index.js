import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { KubernetesHelper } from '../../src/lib/common.js';
import { KgatewayManager } from '../../src/lib/kgateway.js';

const PORTAL_CHART_VERSION = '2.4.0';
const PORTAL_OCI_REGISTRY = 'oci://us-docker.pkg.dev/solo-public/enterprise-kgateway/charts';
const PORTAL_CR_NAME = 'dev-portal';
const PORTAL_PARAMETERS_NAME = `${PORTAL_CR_NAME}-params`;
const PORTAL_WEB_SERVICE_NAME = `portal-${PORTAL_CR_NAME}`;
const KEYCLOAK_SERVICE_NAMESPACE = 'keycloak';
const KEYCLOAK_SERVICE_NAME = 'keycloak';
const KEYCLOAK_SERVICE_PORT = 8080;

/** Installs Solo's Developer Portal (portal-crds + portal), same registry/license as kgateway. */
export class DevPortalFeature extends Feature {
  static REQUIRES_GATEWAY = true;

  constructor(name, config) {
    super(name, config);
    this.namespace = config.namespace || 'kgateway-system';
    this.chartVersion = config.version || PORTAL_CHART_VERSION;
    this.ociRegistry = config.ociRegistry || PORTAL_OCI_REGISTRY;
    this.hostname = config.hostname;
    this.keycloakRealmUrl = config.keycloakRealmUrl || null;
    this.idpServerURL = config.idpServerURL || null;
  }

  /** Every field is optional; the controller fills in working defaults for the deployed web server. */
  buildPortalParameters() {
    return {
      apiVersion: 'portal.solo.io/v1alpha1',
      kind: 'PortalParameters',
      metadata: { name: PORTAL_PARAMETERS_NAME, namespace: this.namespace },
      spec: this.idpServerURL ? { idpServerURL: this.idpServerURL } : {},
    };
  }

  /** Wildcard apiProductRefs - any use case can publish into this portal without this addon knowing about it ahead of time. */
  buildPortal() {
    return {
      apiVersion: 'portal.solo.io/v1alpha1',
      kind: 'Portal',
      metadata: { name: PORTAL_CR_NAME, namespace: this.namespace },
      spec: {
        parametersRef: { name: PORTAL_PARAMETERS_NAME },
        visibility: { public: true },
        apiProductRefs: [{ name: '*', namespace: '*' }],
      },
    };
  }

  /** Fronts the web server the controller deploys for the Portal above - not portal-controller
   * itself, which has no HTTP server of its own. Shares the demo Gateway
   * (FeatureManager.getGatewayRef()) and this.hostname is expected to match whatever frontend
   * serves / on that same hostname, so /v1 and / coexist via path-match precedence. */
  buildHttpRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();
    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'portal', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [
          {
            matches: [{ path: { type: 'PathPrefix', value: '/v1' } }],
            backendRefs: [{ name: PORTAL_WEB_SERVICE_NAME, namespace: this.namespace, port: 8080 }],
          },
        ],
      },
    };
  }

  /** Validates bearer tokens on the portal's own /v1 route - same jwtAuth/GatewayExtension shape as auth-jwt-policy, pointed at a different route/namespace. */
  buildJwtGatewayExtension() {
    return {
      apiVersion: 'gateway.kgateway.dev/v1alpha1',
      kind: 'GatewayExtension',
      metadata: { name: 'dev-portal-jwt-keycloak', namespace: this.namespace },
      spec: {
        jwt: {
          validationMode: 'AllowMissing',
          providers: [
            {
              name: 'keycloak',
              issuer: this.keycloakRealmUrl,
              forwardToken: true,
              jwks: {
                remote: {
                  url: `${this.keycloakRealmUrl}/protocol/openid-connect/certs`,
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

  buildJwtTrafficPolicy() {
    return {
      apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
      kind: 'EnterpriseKgatewayTrafficPolicy',
      metadata: { name: 'dev-portal-jwt', namespace: this.namespace },
      spec: {
        targetRefs: [{ group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'portal' }],
        jwtAuth: { extensionRef: { name: 'dev-portal-jwt-keycloak' } },
      },
    };
  }

  /** A second, distinctly-named grant into the keycloak namespace - auth-jwt-policy already has its own. */
  buildJwtReferenceGrant() {
    return {
      apiVersion: 'gateway.networking.k8s.io/v1beta1',
      kind: 'ReferenceGrant',
      metadata: { name: 'dev-portal-jwt-keycloak-jwks', namespace: KEYCLOAK_SERVICE_NAMESPACE },
      spec: {
        from: [
          { group: 'gateway.kgateway.dev', kind: 'GatewayExtension', namespace: this.namespace },
        ],
        to: [{ group: '', kind: 'Service', name: KEYCLOAK_SERVICE_NAME }],
      },
    };
  }

  async deploy() {
    this.log('Installing Dev Portal CRDs...', 'info');
    await KubernetesHelper.helm([
      'upgrade',
      '-i',
      'portal-crds',
      `${this.ociRegistry}/portal-crds`,
      '-n',
      this.namespace,
      '--version',
      this.chartVersion,
    ]);

    this.log('Installing Dev Portal...', 'info');
    const helmArgs = [
      'upgrade',
      '-i',
      'portal',
      `${this.ociRegistry}/portal`,
      '-n',
      this.namespace,
      '--version',
      this.chartVersion,
      '--wait',
      '--timeout',
      '5m',
    ];
    KgatewayManager.addLicenseKeyToHelmArgs(helmArgs);

    await KubernetesHelper.helm(helmArgs);
    await KubernetesHelper.waitForDeployment(
      this.namespace,
      'portal-controller',
      300,
      this.spinner,
    );

    await this.applyResource(this.buildPortalParameters());
    await this.applyResource(this.buildPortal());

    if (this.hostname) {
      await this.applyResource(this.buildHttpRoute());

      if (this.keycloakRealmUrl) {
        await this.applyResource(this.buildJwtGatewayExtension());
        await this.applyResource(this.buildJwtTrafficPolicy());
        await this.applyResource(this.buildJwtReferenceGrant());
      }
    }

    this.log('Dev Portal installed successfully', 'success');
  }

  async cleanup() {
    this.log('Cleaning up Dev Portal...', 'info');
    await this.deleteResource('EnterpriseKgatewayTrafficPolicy', 'dev-portal-jwt');
    await this.deleteResource('GatewayExtension', 'dev-portal-jwt-keycloak');
    await this.deleteResource(
      'ReferenceGrant',
      'dev-portal-jwt-keycloak-jwks',
      KEYCLOAK_SERVICE_NAMESPACE,
    );
    await this.deleteResource('HTTPRoute', 'portal');
    await this.deleteResource('Portal', PORTAL_CR_NAME);
    await this.deleteResource('PortalParameters', PORTAL_PARAMETERS_NAME);
    await KubernetesHelper.helm(['uninstall', 'portal', '-n', this.namespace], {
      ignoreError: true,
      spinner: this.spinner,
    });
    await KubernetesHelper.helm(['uninstall', 'portal-crds', '-n', this.namespace], {
      ignoreError: true,
      spinner: this.spinner,
    });
    this.log('Dev Portal cleaned up', 'success');
  }
}
