import { Feature } from '../../src/lib/feature.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

const BACKEND_PORT = 8080;
const CLUSTER_ISSUER = 'selfsigned-issuer';
const VALIDATION_MODE = 'Require';

/**
 * Builds a dedicated Gateway that requires client certificates (mTLS) for a single tenant -
 * its own cert-manager CA chain (a namespaced self-signed Issuer, a CA Certificate, and a
 * second namespaced Issuer that signs client certs off that CA), a client Certificate the SE
 * downloads to authenticate, and a `ListenerPolicy` validating inbound client certs against
 * the CA Secret - the same mechanism routing-mtls-multi-tenant uses per listener.
 */
export class RoutingMtlsSingleTenantFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.resourceName = config.instanceName || name;
    this.hostname = config.hostname;
    this.backendName = config.backendName;
    this.gatewayName = config.gatewayName || `${this.resourceName}-gateway`;

    this.caIssuerName = `${this.resourceName}-ca-issuer`;
    this.caCertName = `${this.resourceName}-ca-cert`;
    this.caSecretName = `${this.resourceName}-ca`;
    this.clientIssuerName = `${this.resourceName}-client-issuer`;
    this.clientCertName = `${this.resourceName}-client-cert`;
    this.clientSecretName = `${this.resourceName}-client`;
    this.listenerPolicyName = `${this.resourceName}-listener-policy`;
  }

  /** @throws {Error} if config.hostname or config.backendName is missing */
  validate() {
    if (!this.hostname) {
      throw new Error('routing-mtls-single-tenant requires config.hostname');
    }
    if (!this.backendName) {
      throw new Error('routing-mtls-single-tenant requires config.backendName');
    }
    return true;
  }

  /** Builds the namespaced, self-signed Issuer this feature's own CA Certificate is issued from. */
  buildCaIssuer() {
    return {
      apiVersion: 'cert-manager.io/v1',
      kind: 'Issuer',
      metadata: { name: this.caIssuerName, namespace: this.namespace },
      spec: { selfSigned: {} },
    };
  }

  /** Builds the CA Certificate (isCA: true), producing the CA Secret client certs are validated against. */
  buildCaCertificate() {
    return {
      apiVersion: 'cert-manager.io/v1',
      kind: 'Certificate',
      metadata: { name: this.caCertName, namespace: this.namespace },
      spec: {
        isCA: true,
        commonName: this.caCertName,
        secretName: this.caSecretName,
        issuerRef: { name: this.caIssuerName, kind: 'Issuer', group: 'cert-manager.io' },
      },
    };
  }

  /** Builds the namespaced Issuer that signs client certs off the CA Secret. */
  buildClientIssuer() {
    return {
      apiVersion: 'cert-manager.io/v1',
      kind: 'Issuer',
      metadata: { name: this.clientIssuerName, namespace: this.namespace },
      spec: { ca: { secretName: this.caSecretName } },
    };
  }

  /** Builds the client Certificate the SE downloads - its Secret holds both tls.crt and tls.key, by construction. */
  buildClientCertificate() {
    return {
      apiVersion: 'cert-manager.io/v1',
      kind: 'Certificate',
      metadata: { name: this.clientCertName, namespace: this.namespace },
      spec: {
        commonName: this.clientCertName,
        secretName: this.clientSecretName,
        issuerRef: { name: this.clientIssuerName, kind: 'Issuer', group: 'cert-manager.io' },
      },
    };
  }

  /** Builds the ListenerPolicy requiring client certs signed by this feature's CA on the Gateway's only listener. */
  buildListenerPolicy() {
    return {
      apiVersion: 'gateway.kgateway.dev/v1alpha1',
      kind: 'ListenerPolicy',
      metadata: { name: this.listenerPolicyName, namespace: this.namespace },
      spec: {
        targetRefs: [
          { group: 'gateway.networking.k8s.io', kind: 'Gateway', name: this.gatewayName },
        ],
        default: {
          clientCertificateValidation: {
            mode: VALIDATION_MODE,
            caCertificateRefs: [{ name: this.caSecretName, kind: 'Secret', group: '' }],
          },
        },
      },
    };
  }

  /** Builds the single HTTPRoute to backendName, parented to this feature's own dedicated Gateway. */
  buildHttpRoute() {
    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: this.resourceName, namespace: this.namespace },
      spec: {
        parentRefs: [{ name: this.gatewayName, namespace: this.namespace, sectionName: 'https' }],
        hostnames: [this.hostname],
        rules: [{ backendRefs: [{ name: this.backendName, port: BACKEND_PORT }] }],
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildCaIssuer());
    await this.applyResource(this.buildCaCertificate());
    await this.applyResource(this.buildClientIssuer());
    await this.applyResource(this.buildClientCertificate());

    if (this.dryRun) {
      this.renderResource(
        DedicatedGateway.build({
          name: this.gatewayName,
          namespace: this.namespace,
          hostname: this.hostname,
          clusterIssuer: CLUSTER_ISSUER,
          includeHttpListener: false,
        }),
      );
    } else {
      await DedicatedGateway.install({
        name: this.gatewayName,
        namespace: this.namespace,
        hostname: this.hostname,
        label: 'routing-mtls-single-tenant',
        clusterIssuer: CLUSTER_ISSUER,
        includeHttpListener: false,
        spinner: this.spinner,
      });
    }

    await this.applyResource(this.buildListenerPolicy());
    await this.applyResource(this.buildHttpRoute());
  }

  /** Consumers before what they reference: route, policy, and Gateway, then the cert chain leaf to root. */
  cleanupTargets() {
    return [
      { kind: 'HTTPRoute', name: this.resourceName },
      { kind: 'ListenerPolicy', name: this.listenerPolicyName },
      ...DedicatedGateway.cleanupTargets({
        name: this.gatewayName,
        hostname: this.hostname,
        force: this.force,
      }),
      { kind: 'Certificate', name: this.clientCertName },
      { kind: 'Secret', name: this.clientSecretName },
      { kind: 'Issuer', name: this.clientIssuerName },
      { kind: 'Certificate', name: this.caCertName },
      { kind: 'Secret', name: this.caSecretName },
      { kind: 'Issuer', name: this.caIssuerName },
    ].map(target => ({ ...target, namespace: this.namespace }));
  }

  async cleanup() {
    await this.deleteCleanupTargets();
  }
}
