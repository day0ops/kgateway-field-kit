import { Feature } from '../../src/lib/feature.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

const BACKEND_PORT = 8080;
const CLUSTER_ISSUER = 'selfsigned-issuer';

/**
 * Builds a dedicated Gateway with one HTTPS listener (and cert-manager-issued certificate) per
 * hostname, plus one HTTPRoute per hostname to `backendName`. TLS termination (single
 * `hostname`) and SNI matching (multiple `hostnames`) share this one feature, since
 * `DedicatedGateway.build` already issues a distinct cert per host.
 */
export class RoutingTlsSniFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.resourceName = config.instanceName || name;
    this.hosts = config.hostnames || (config.hostname ? [config.hostname] : []);
    this.backendName = config.backendName;
    this.gatewayName = config.gatewayName || `${this.resourceName}-gateway`;
  }

  /** @throws {Error} if config.backendName or every hostname is missing */
  validate() {
    if (!this.backendName) {
      throw new Error('routing-tls-sni requires config.backendName');
    }
    if (this.hosts.length === 0) {
      throw new Error('routing-tls-sni requires config.hostname or config.hostnames');
    }
    return true;
  }

  /** The HTTPRoute name for hostname index `i`, suffixed the same way as its listener. */
  routeName(i) {
    return `${this.resourceName}${DedicatedGateway.listenerSuffix(this.hosts, i)}`;
  }

  /** Builds one HTTPRoute per hostname, parented to that hostname's own HTTPS listener section. */
  buildHttpRoutes() {
    return this.hosts.map((host, i) => ({
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: this.routeName(i), namespace: this.namespace },
      spec: {
        parentRefs: [
          {
            name: this.gatewayName,
            namespace: this.namespace,
            sectionName: DedicatedGateway.httpsListenerName(this.hosts, i),
          },
        ],
        hostnames: [host],
        rules: [{ backendRefs: [{ name: this.backendName, port: BACKEND_PORT }] }],
      },
    }));
  }

  async deploy() {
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
        label: 'routing-tls-sni',
        clusterIssuer: CLUSTER_ISSUER,
        includeHttpListener: false,
        spinner: this.spinner,
      });
    }

    for (const route of this.buildHttpRoutes()) {
      await this.applyResource(route);
    }
  }

  /** Every per-hostname HTTPRoute, then the Gateway and its per-listener TLS certs. */
  cleanupTargets() {
    return [
      ...this.hosts.map((_host, i) => ({ kind: 'HTTPRoute', name: this.routeName(i) })),
      ...DedicatedGateway.cleanupTargets({
        name: this.gatewayName,
        hostnames: this.hosts,
        force: this.force,
      }),
    ].map(target => ({ ...target, namespace: this.namespace }));
  }

  async cleanup() {
    await this.deleteCleanupTargets();
  }
}
