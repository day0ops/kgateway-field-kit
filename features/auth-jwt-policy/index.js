import { Feature, FeatureManager } from '../../src/lib/feature.js';

const HTTP_PORT = 8080;
const DEFAULT_KEYCLOAK_BASE_URL = 'http://keycloak.keycloak.svc.cluster.local:8080';
const DEFAULT_REALM = 'kgateway-demo';
const KEYCLOAK_SERVICE_NAMESPACE = 'keycloak';
const KEYCLOAK_SERVICE_NAME = 'keycloak';

/** Builds the JWT-verifying TrafficPolicy protecting skygate's writes, plus an unprotected /v1/whoami route. */
export class AuthJwtPolicyFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.realm = config.realm || DEFAULT_REALM;
    this.keycloakBaseUrl = config.keycloakBaseUrl || DEFAULT_KEYCLOAK_BASE_URL;
    this.backendName = config.backendName || 'skygate';
    this.hostname = config.hostname;
    this.targetRouteName = config.targetRouteName || null;
    this.requiredRole = config.requiredRole || null;
    this.claimPath = config.claimPath || 'realm_access.roles';
    this.nestedClaimDelimiter = config.nestedClaimDelimiter || '.';
  }

  get issuerUrl() {
    return `${this.keycloakBaseUrl}/realms/${this.realm}`;
  }

  get jwksUrl() {
    return `${this.issuerUrl}/protocol/openid-connect/certs`;
  }

  /**
   * Authorizes this TrafficPolicy's cross-namespace jwks backendRef into the keycloak
   * namespace - required by Gateway API whenever a reference's namespace differs from its own.
   */
  buildReferenceGrant() {
    return {
      apiVersion: 'gateway.networking.k8s.io/v1beta1',
      kind: 'ReferenceGrant',
      metadata: { name: 'auth-jwt-keycloak-jwks', namespace: KEYCLOAK_SERVICE_NAMESPACE },
      spec: {
        from: [
          {
            group: 'enterprisekgateway.solo.io',
            kind: 'EnterpriseKgatewayTrafficPolicy',
            namespace: this.namespace,
          },
        ],
        to: [{ group: '', kind: 'Service', name: KEYCLOAK_SERVICE_NAME }],
      },
    };
  }

  /**
   * JWT verification is `entJWT` (inline), never `jwtAuth` (a reference to a separate
   * GatewayExtension) - confirmed live: entRBAC's jwtPrincipal claim matching never sees a
   * jwtAuth-verified token's claims, on the same resource or a separate one, and always denies
   * regardless of role. entJWT + entRBAC on this one resource is the combination that actually
   * works. `permissions` is required on an entRBAC policy - a policy with only `principals` and
   * no `permissions` denies every request, since an absent permissions matches nothing.
   */
  buildTrafficPolicy() {
    const spec = {
      targetRefs: [
        {
          group: 'gateway.networking.k8s.io',
          kind: 'HTTPRoute',
          name: this.targetRouteName || 'auth-jwt-writes',
        },
      ],
      entJWT: {
        beforeExtAuth: {
          providers: {
            keycloak: {
              issuer: this.issuerUrl,
              jwks: {
                remote: {
                  url: this.jwksUrl,
                  backendRef: {
                    name: KEYCLOAK_SERVICE_NAME,
                    namespace: KEYCLOAK_SERVICE_NAMESPACE,
                    port: HTTP_PORT,
                  },
                },
              },
            },
          },
        },
      },
    };

    if (this.requiredRole) {
      spec.entRBAC = {
        policies: {
          [`require-${this.requiredRole}`]: {
            nestedClaimDelimiter: this.nestedClaimDelimiter,
            permissions: { pathPrefix: '/' },
            principals: [
              {
                jwtPrincipal: {
                  provider: 'keycloak',
                  claims: { [this.claimPath]: this.requiredRole },
                  matcher: 'ListContains',
                },
              },
            ],
          },
        },
      };
    }

    return {
      apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
      kind: 'EnterpriseKgatewayTrafficPolicy',
      metadata: { name: 'auth-jwt-policy', namespace: this.namespace },
      spec,
    };
  }

  /** The protected route the TrafficPolicy's targetRef points at - skygate's write methods. */
  buildWriteRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();

    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'auth-jwt-writes', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [
          {
            matches: [
              { method: 'POST', path: { type: 'PathPrefix', value: '/v1' } },
              { method: 'PATCH', path: { type: 'PathPrefix', value: '/v1' } },
              { method: 'DELETE', path: { type: 'PathPrefix', value: '/v1' } },
            ],
            backendRefs: [{ name: this.backendName, port: HTTP_PORT }],
          },
        ],
      },
    };
  }

  /** A separate, unprotected route - /v1/whoami reflects whatever identity header IS present. */
  buildWhoamiRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();

    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'auth-jwt-whoami', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [
          {
            matches: [{ path: { type: 'Exact', value: '/v1/whoami' } }],
            backendRefs: [{ name: this.backendName, port: HTTP_PORT }],
          },
        ],
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildTrafficPolicy());
    if (!this.targetRouteName) {
      await this.applyResource(this.buildWriteRoute());
      await this.applyResource(this.buildWhoamiRoute());
    }
    await this.applyResource(this.buildReferenceGrant());
  }

  async cleanup() {
    await this.deleteResource('EnterpriseKgatewayTrafficPolicy', 'auth-jwt-policy');
    if (!this.targetRouteName) {
      await this.deleteResource('HTTPRoute', 'auth-jwt-writes');
      await this.deleteResource('HTTPRoute', 'auth-jwt-whoami');
    }
    await this.deleteResource(
      'ReferenceGrant',
      'auth-jwt-keycloak-jwks',
      KEYCLOAK_SERVICE_NAMESPACE,
    );
  }
}
