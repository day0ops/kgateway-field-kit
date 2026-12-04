import { Feature } from '../../src/lib/feature.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

const BACKEND_PORT = 8080;
const CLUSTER_ISSUER = 'selfsigned-issuer';
const VALIDATION_MODE = 'Require';

/**
 * Builds one dedicated Gateway shared by several tenants - one HTTPS listener per tenant
 * hostname - but keeps each tenant's mTLS trust boundary separate: every tenant gets its own
 * cert-manager CA chain (mirroring routing-mtls-single-tenant's shape) and its own
 * `ListenerPolicy`, targeted at only that tenant's listener via `sectionName`. A client cert
 * signed off tenant A's CA is therefore rejected by tenant B's listener, even though both
 * listeners live on the same Gateway.
 */
export class RoutingMtlsMultiTenantFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.resourceName = config.instanceName || name;
    this.tenants = config.tenants || [];
    this.backendName = config.backendName;
    this.gatewayName = config.gatewayName || `${this.resourceName}-gateway`;
    this.hosts = this.tenants.map(t => t.hostname);
  }

  /** @throws {Error} if config.tenants or config.backendName is missing */
  validate() {
    if (this.tenants.length === 0) {
      throw new Error('routing-mtls-multi-tenant requires config.tenants');
    }
    if (!this.backendName) {
      throw new Error('routing-mtls-multi-tenant requires config.backendName');
    }
    return true;
  }

  /** The CA Secret name a tenant's client certs are validated against. */
  caSecretName(tenant) {
    return `${this.resourceName}-${tenant.name}-ca`;
  }

  /** Builds the namespaced, self-signed Issuer this tenant's own CA Certificate is issued from. */
  buildCaIssuer(tenant) {
    return {
      apiVersion: 'cert-manager.io/v1',
      kind: 'Issuer',
      metadata: {
        name: `${this.resourceName}-${tenant.name}-ca-issuer`,
        namespace: this.namespace,
      },
      spec: { selfSigned: {} },
    };
  }

  /** Builds the CA Certificate (isCA: true) for this tenant, producing the CA Secret its own client certs validate against. */
  buildCaCertificate(tenant) {
    const caCertName = `${this.resourceName}-${tenant.name}-ca-cert`;
    return {
      apiVersion: 'cert-manager.io/v1',
      kind: 'Certificate',
      metadata: { name: caCertName, namespace: this.namespace },
      spec: {
        isCA: true,
        commonName: caCertName,
        secretName: this.caSecretName(tenant),
        issuerRef: {
          name: `${this.resourceName}-${tenant.name}-ca-issuer`,
          kind: 'Issuer',
          group: 'cert-manager.io',
        },
      },
    };
  }

  /** Builds the namespaced Issuer that signs this tenant's client certs off its own CA Secret. */
  buildClientIssuer(tenant) {
    return {
      apiVersion: 'cert-manager.io/v1',
      kind: 'Issuer',
      metadata: {
        name: `${this.resourceName}-${tenant.name}-client-issuer`,
        namespace: this.namespace,
      },
      spec: { ca: { secretName: this.caSecretName(tenant) } },
    };
  }

  /** Builds the client Certificate this tenant's SE downloads - its Secret holds tls.crt and tls.key, by construction. */
  buildClientCertificate(tenant) {
    const clientCertName = `${this.resourceName}-${tenant.name}-client-cert`;
    return {
      apiVersion: 'cert-manager.io/v1',
      kind: 'Certificate',
      metadata: { name: clientCertName, namespace: this.namespace },
      spec: {
        commonName: clientCertName,
        secretName: `${this.resourceName}-${tenant.name}-client`,
        issuerRef: {
          name: `${this.resourceName}-${tenant.name}-client-issuer`,
          kind: 'Issuer',
          group: 'cert-manager.io',
        },
      },
    };
  }

  /**
   * Builds this tenant's ListenerPolicy - targets only its own listener's sectionName, so its
   * CA is enforced there and nowhere else on the shared Gateway.
   */
  buildListenerPolicy(tenant, i) {
    return {
      apiVersion: 'gateway.kgateway.dev/v1alpha1',
      kind: 'ListenerPolicy',
      metadata: {
        name: `${this.resourceName}-${tenant.name}-listener-policy`,
        namespace: this.namespace,
      },
      spec: {
        targetRefs: [
          {
            group: 'gateway.networking.k8s.io',
            kind: 'Gateway',
            name: this.gatewayName,
            sectionName: DedicatedGateway.httpsListenerName(this.hosts, i),
          },
        ],
        default: {
          clientCertificateValidation: {
            mode: VALIDATION_MODE,
            caCertificateRefs: [{ name: this.caSecretName(tenant), kind: 'Secret', group: '' }],
          },
        },
      },
    };
  }

  /** Builds this tenant's HTTPRoute, parented to its own listener's sectionName. */
  buildHttpRoute(tenant, i) {
    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: `${this.resourceName}-${tenant.name}`, namespace: this.namespace },
      spec: {
        parentRefs: [
          {
            name: this.gatewayName,
            namespace: this.namespace,
            sectionName: DedicatedGateway.httpsListenerName(this.hosts, i),
          },
        ],
        hostnames: [tenant.hostname],
        rules: [{ backendRefs: [{ name: this.backendName, port: BACKEND_PORT }] }],
      },
    };
  }

  async deploy() {
    for (const tenant of this.tenants) {
      await this.applyResource(this.buildCaIssuer(tenant));
      await this.applyResource(this.buildCaCertificate(tenant));
      await this.applyResource(this.buildClientIssuer(tenant));
      await this.applyResource(this.buildClientCertificate(tenant));
    }

    if (this.dryRun) {
      this.renderResource(
        DedicatedGateway.build({
          name: this.gatewayName,
          namespace: this.namespace,
          hostnames: this.hosts,
          clusterIssuer: CLUSTER_ISSUER,
          includeHttpListener: false,
        }),
      );
    } else {
      await DedicatedGateway.install({
        name: this.gatewayName,
        namespace: this.namespace,
        hostnames: this.hosts,
        label: 'routing-mtls-multi-tenant',
        clusterIssuer: CLUSTER_ISSUER,
        includeHttpListener: false,
        spinner: this.spinner,
      });
    }

    for (let i = 0; i < this.tenants.length; i++) {
      await this.applyResource(this.buildListenerPolicy(this.tenants[i], i));
    }
    for (let i = 0; i < this.tenants.length; i++) {
      await this.applyResource(this.buildHttpRoute(this.tenants[i], i));
    }
  }

  /** Consumers before what they reference: routes, policies, and Gateway, then each tenant's cert chain leaf to root. */
  cleanupTargets() {
    const prefix = tenant => `${this.resourceName}-${tenant.name}`;
    return [
      ...this.tenants.map(tenant => ({ kind: 'HTTPRoute', name: prefix(tenant) })),
      ...this.tenants.map(tenant => ({
        kind: 'ListenerPolicy',
        name: `${prefix(tenant)}-listener-policy`,
      })),
      ...DedicatedGateway.cleanupTargets({
        name: this.gatewayName,
        hostnames: this.hosts,
        force: this.force,
      }),
      ...this.tenants.flatMap(tenant => [
        { kind: 'Certificate', name: `${prefix(tenant)}-client-cert` },
        { kind: 'Secret', name: `${prefix(tenant)}-client` },
        { kind: 'Issuer', name: `${prefix(tenant)}-client-issuer` },
        { kind: 'Certificate', name: `${prefix(tenant)}-ca-cert` },
        { kind: 'Secret', name: this.caSecretName(tenant) },
        { kind: 'Issuer', name: `${prefix(tenant)}-ca-issuer` },
      ]),
    ].map(target => ({ ...target, namespace: this.namespace }));
  }

  async cleanup() {
    await this.deleteCleanupTargets();
  }
}
