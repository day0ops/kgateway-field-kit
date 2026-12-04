import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

const DEFAULT_IMAGE = 'mccutchen/go-httpbin:2.26.0';
const HTTP_PORT = 8080;
const CLUSTER_ISSUER = 'selfsigned-issuer';

/**
 * Renders a go-httpbin Deployment+Service instance for the enterprise-capabilities-tour
 * walkthrough - its public backend, standing in for `skygate` for this tour only. When
 * `config.hostname` is set, also provisions a dedicated Gateway for this instance (with an
 * access-log ListenerPolicy attached) and points FeatureManager's gateway ref at it, so every
 * later screen's feature attaches to this tour's own Gateway - never the shared
 * `kgw-gateway`/`skygate-gateway`.
 */
export class WorkshopBackendFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.resourceName = config.instanceName || name;
    this.image = config.image || DEFAULT_IMAGE;
    this.httpPort = config.httpPort || HTTP_PORT;
    this.hostname = config.hostname;
    this.gatewayName = config.gatewayName || `${this.resourceName}-gateway`;
  }

  /** Builds the go-httpbin Deployment object (not applied directly - always rendered to YAML). */
  buildDeployment() {
    return {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: {
        name: this.resourceName,
        namespace: this.namespace,
        labels: { app: this.resourceName },
      },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: this.resourceName } },
        template: {
          metadata: { labels: { app: this.resourceName } },
          spec: {
            containers: [
              {
                name: 'go-httpbin',
                image: this.image,
                imagePullPolicy: 'Always',
                ports: [{ name: 'http', containerPort: this.httpPort }],
                env: [{ name: 'PORT', value: String(this.httpPort) }],
                livenessProbe: { httpGet: { path: '/status/200', port: 'http' } },
                readinessProbe: { httpGet: { path: '/status/200', port: 'http' } },
              },
            ],
          },
        },
      },
    };
  }

  /** Builds the go-httpbin Service object. */
  buildService() {
    return {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: {
        name: this.resourceName,
        namespace: this.namespace,
        labels: { app: this.resourceName },
      },
      spec: {
        selector: { app: this.resourceName },
        ports: [{ name: 'http', port: this.httpPort, targetPort: 'http' }],
      },
    };
  }

  /** Builds the access-log ListenerPolicy, targeting this feature's own dedicated Gateway -
   * stdout JSON access logs, with no external collector dependency (this tour's profile doesn't
   * install the telemetry addon). */
  buildAccessLogPolicy() {
    return {
      apiVersion: 'gateway.kgateway.dev/v1alpha1',
      kind: 'ListenerPolicy',
      metadata: { name: `${this.gatewayName}-access-log`, namespace: this.namespace },
      spec: {
        targetRefs: [
          { group: 'gateway.networking.k8s.io', kind: 'Gateway', name: this.gatewayName },
        ],
        default: {
          httpSettings: {
            accessLog: [
              {
                fileSink: {
                  path: '/dev/stdout',
                  jsonFormat: {
                    start_time: '%START_TIME%',
                    method: '%REQ(:METHOD)%',
                    path: '%REQ(X-ENVOY-ORIGINAL-PATH?:PATH)%',
                    protocol: '%PROTOCOL%',
                    response_code: '%RESPONSE_CODE%',
                    response_flags: '%RESPONSE_FLAGS%',
                    bytes_received: '%BYTES_RECEIVED%',
                    bytes_sent: '%BYTES_SENT%',
                    duration_ms: '%DURATION%',
                    upstream_host: '%UPSTREAM_HOST%',
                    upstream_cluster: '%UPSTREAM_CLUSTER%',
                    authority: '%REQ(:AUTHORITY)%',
                    user_agent: '%REQ(USER-AGENT)%',
                    request_id: '%REQ(X-REQUEST-ID)%',
                  },
                },
              },
            ],
          },
        },
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildDeployment());
    await this.applyResource(this.buildService());
    if (!this.hostname) return;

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
        label: 'workshop-backend',
        clusterIssuer: CLUSTER_ISSUER,
        includeHttpListener: false,
        spinner: this.spinner,
      });
    }
    // Set in dry-run too, so rendered policies/routes that follow attach to this Gateway, as
    // they do live.
    FeatureManager.setGatewayRef({ name: this.gatewayName, namespace: this.namespace });

    await this.applyResource(this.buildAccessLogPolicy());
  }

  /** The access-log policy and Gateway (with its TLS cert) before the backend they front. */
  cleanupTargets() {
    const targets = [];
    if (this.hostname) {
      targets.push({ kind: 'ListenerPolicy', name: `${this.gatewayName}-access-log` });
      targets.push(
        ...DedicatedGateway.cleanupTargets({
          name: this.gatewayName,
          hostname: this.hostname,
          force: this.force,
        }),
      );
    }
    targets.push(
      { kind: 'Service', name: this.resourceName },
      { kind: 'Deployment', name: this.resourceName },
    );
    return targets.map(target => ({ ...target, namespace: this.namespace }));
  }

  async cleanup() {
    await this.deleteCleanupTargets();
  }
}
