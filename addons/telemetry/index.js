import { readdir, readFile, writeFile, unlink } from 'fs/promises';
import { basename, dirname, extname, join } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';
import yaml from 'js-yaml';
import { Feature } from '../../src/lib/feature.js';
import { KubernetesHelper, CommandRunner } from '../../src/lib/common.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

const PROMETHEUS_STACK_VERSION = '93.1.1';
const LOKI_VERSION = '7.5.0';
const TEMPO_DISTRIBUTED_VERSION = '1.61.3';
const OTEL_COLLECTOR_VERSION = '0.127.2';
const GRAFANA_GATEWAY_NAME = 'grafana-gateway';
const GRAFANA_DASHBOARD_LABEL = 'grafana_dashboard';
const KGATEWAY_NAMESPACE = process.env.KGATEWAY_NAMESPACE || 'kgateway-system';
const SKYGATE_GATEWAY_NAME = 'skygate-gateway';
const DASHBOARDS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'dashboards');

/** Installs a bare Prometheus/Grafana/Loki/Tempo observability platform on chart defaults. */
export class TelemetryFeature extends Feature {
  // Its dedicated Gateway needs the enterprise-kgateway GatewayClass, which only exists once
  // the main kgateway chart has installed - so this must run after the gateway, not before.
  static REQUIRES_GATEWAY = true;

  constructor(name, config) {
    super(name, config);
    this.namespace = config.namespace || 'telemetry';
    const chartVersions = config.chartVersions || {};
    this.prometheusStackVersion =
      chartVersions['kube-prom-stack']?.version || PROMETHEUS_STACK_VERSION;
    this.lokiVersion = chartVersions.loki?.version || LOKI_VERSION;
    this.tempoVersion = chartVersions.tempo?.version || TEMPO_DISTRIBUTED_VERSION;
    this.otelCollectorVersion = chartVersions['otel-collector']?.version || OTEL_COLLECTOR_VERSION;
    this.grafanaAdminUsername = process.env.GRAFANA_ADMIN_USERNAME || '';
    this.grafanaAdminPassword = process.env.GRAFANA_ADMIN_PASSWORD || '';
    this.grafanaHostname = config.grafanaHostname;
  }

  /** Builds the HTTPRoute fronting Grafana's Service. */
  buildHttpRoute(gatewayRef) {
    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'grafana', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.grafanaHostname ? [this.grafanaHostname] : undefined,
        rules: [
          {
            backendRefs: [
              { name: 'kube-prometheus-stack-grafana', namespace: this.namespace, port: 80 },
            ],
          },
        ],
      },
    };
  }

  /** Selects every gateway-proxy pod cluster-wide (kgateway auto-labels every proxy pod it
   * manages with `kgateway: kube-gateway`, regardless of which Gateway created it) - covers
   * skygate-gateway today and any future dedicated Gateway automatically, with no per-Gateway
   * wiring. namespaceSelector must be explicit: a PodMonitor only watches its own namespace by
   * default, and these pods live in kgateway-system, not telemetry. honorLabels keeps a scraped
   * metric's own `namespace` label (e.g. which TrafficPolicy's namespace it's reporting on) -
   * without it, Prometheus renames the conflict to `exported_namespace` and `namespace` becomes
   * the scrape target's own (always kgateway-system here), breaking dashboard $namespace filters
   * for anything but "All". */
  buildGatewayProxyPodMonitor() {
    return {
      apiVersion: 'monitoring.coreos.com/v1',
      kind: 'PodMonitor',
      metadata: {
        name: 'gateway-proxy-metrics',
        namespace: this.namespace,
        labels: { release: 'kube-prometheus-stack' },
      },
      spec: {
        namespaceSelector: { any: true },
        selector: { matchLabels: { kgateway: 'kube-gateway' } },
        podMetricsEndpoints: [{ port: 'http-monitoring', path: '/metrics', honorLabels: true }],
      },
    };
  }

  /** Selects the kgateway control-plane pod (labeled `kgateway: kgateway`). honorLabels: see
   * buildGatewayProxyPodMonitor - the control plane's translator/reconciler metrics carry their
   * own `namespace` label (which resource's namespace was processed), which this preserves. */
  buildControlPlanePodMonitor() {
    return {
      apiVersion: 'monitoring.coreos.com/v1',
      kind: 'PodMonitor',
      metadata: {
        name: 'kgateway-control-plane-metrics',
        namespace: this.namespace,
        labels: { release: 'kube-prometheus-stack' },
      },
      spec: {
        namespaceSelector: { any: true },
        selector: { matchLabels: { kgateway: 'kgateway' } },
        podMetricsEndpoints: [{ port: 'metrics', path: '/metrics', honorLabels: true }],
      },
    };
  }

  /** The OTel Collector's own config (not Helm values) - a logs-only pipeline bridging Envoy's
   * gRPC-only OTel access-log export to Loki's HTTP-only OTLP ingestion endpoint. Metrics and
   * traces don't need this collector at all (see buildGatewayProxyPodMonitor/
   * buildControlPlanePodMonitor for metrics, and Tempo's own native OTLP receiver for traces) -
   * the chart's default config ships all three pipelines, so traces/metrics must be explicitly
   * nulled out or this "logs-only" collector would also run them. */
  buildLogsCollectorConfig() {
    return {
      receivers: {
        otlp: {
          protocols: {
            grpc: { endpoint: '0.0.0.0:4317' },
            http: { endpoint: '0.0.0.0:4318' },
          },
        },
      },
      exporters: {
        'otlphttp/loki': { endpoint: `http://loki.${this.namespace}.svc.cluster.local:3100/otlp` },
      },
      service: {
        pipelines: {
          traces: null,
          metrics: null,
          logs: { receivers: ['otlp'], exporters: ['otlphttp/loki'] },
        },
      },
    };
  }

  /** Helm values (not a k8s resource) for kube-prometheus-stack's Grafana - wires Loki up as a
   * queryable datasource. Nothing else does this: kube-prometheus-stack only auto-adds its own
   * bundled Prometheus, and Loki ships as a wholly separate Helm release this addon installs
   * independently, so without this Grafana has no way to query the logs it's already receiving. */
  buildLokiDatasourceValues() {
    return {
      grafana: {
        additionalDataSources: [
          {
            name: 'Loki',
            type: 'loki',
            url: `http://loki.${this.namespace}.svc.cluster.local:3100`,
            access: 'proxy',
          },
        ],
      },
    };
  }

  /** Authorizes the kgateway-system ListenerPolicy below to reference the tempo-distributor and
   * otel-logs-collector Services in this namespace (its tracing/access-log sinks) - required
   * because ListenerPolicy's own targetRefs are same-namespace-only, but its backendRefs can
   * cross namespaces with a grant. Scoped to just those two Services, not every Service here. */
  buildTelemetryReferenceGrant() {
    return {
      apiVersion: 'gateway.networking.k8s.io/v1beta1',
      kind: 'ReferenceGrant',
      metadata: { name: 'allow-kgateway-system-listenerpolicy', namespace: this.namespace },
      spec: {
        from: [
          { group: 'gateway.kgateway.dev', kind: 'ListenerPolicy', namespace: KGATEWAY_NAMESPACE },
        ],
        to: [
          { group: '', kind: 'Service', name: 'otel-logs-collector' },
          { group: '', kind: 'Service', name: 'tempo-distributor' },
        ],
      },
    };
  }

  /** Wires access logs and tracing onto skygate-gateway - the Gateway every usecase's traffic
   * flows through once configured with a hostname (see UseCaseDeployer.renderUseCase). Must live
   * in kgateway-system, the Gateway's own namespace - ListenerPolicy targeting is
   * same-namespace-only. The access log
   * attributes cover request/response timing (4 phases), payload sizes, routing/error context, and
   * the Portal's per-request app/team attribution (empty for requests that don't go through
   * portalApiKeyAuth). */
  buildGatewayTelemetryPolicy() {
    const metadataPath = key => `envoy.filters.http.ext_authz:portalApiKeyAuth:${key}`;
    const attr = (key, value) => ({ key, value: { stringValue: value } });

    return {
      apiVersion: 'gateway.kgateway.dev/v1alpha1',
      kind: 'ListenerPolicy',
      metadata: { name: 'skygate-gateway-telemetry', namespace: KGATEWAY_NAMESPACE },
      spec: {
        targetRefs: [
          { group: 'gateway.networking.k8s.io', kind: 'Gateway', name: SKYGATE_GATEWAY_NAME },
        ],
        default: {
          httpSettings: {
            accessLog: [
              {
                openTelemetry: {
                  grpcService: {
                    backendRef: {
                      name: 'otel-logs-collector',
                      namespace: this.namespace,
                      port: 4317,
                    },
                    logName: 'skygate-gateway-access-logs',
                  },
                  body: '%REQ(:METHOD)% %REQ(X-ENVOY-ORIGINAL-PATH?:PATH)% %RESPONSE_CODE%',
                  attributes: {
                    values: [
                      attr('start_time', '%START_TIME%'),
                      attr('request_duration_ms', '%REQUEST_DURATION%'),
                      attr('response_duration_ms', '%RESPONSE_DURATION%'),
                      attr('response_tx_duration_ms', '%RESPONSE_TX_DURATION%'),
                      attr('duration_ms', '%DURATION%'),
                      attr('bytes_received', '%BYTES_RECEIVED%'),
                      attr('bytes_sent', '%BYTES_SENT%'),
                      attr('protocol', '%PROTOCOL%'),
                      attr('response_code', '%RESPONSE_CODE%'),
                      attr('response_code_details', '%RESPONSE_CODE_DETAILS%'),
                      attr('response_flags', '%RESPONSE_FLAGS%'),
                      attr('upstream_cluster', '%UPSTREAM_CLUSTER%'),
                      attr('upstream_host', '%UPSTREAM_HOST%'),
                      attr('route_name', '%ROUTE_NAME%'),
                      attr('method', '%REQ(:METHOD)%'),
                      attr('path', '%REQ(X-ENVOY-ORIGINAL-PATH?:PATH)%'),
                      attr('authority', '%REQ(:AUTHORITY)%'),
                      attr('user_agent', '%REQ(USER-AGENT)%'),
                      attr('request_id', '%REQ(X-REQUEST-ID)%'),
                      attr('downstream_remote_address', '%DOWNSTREAM_REMOTE_ADDRESS%'),
                      attr(
                        'application_id',
                        `%DYNAMIC_METADATA(${metadataPath('application_id')})%`,
                      ),
                      attr(
                        'application_name',
                        `%DYNAMIC_METADATA(${metadataPath('application_name')})%`,
                      ),
                      attr('tier', `%DYNAMIC_METADATA(${metadataPath('customMetadata:tier')})%`),
                    ],
                  },
                },
              },
            ],
            tracing: {
              provider: {
                openTelemetry: {
                  grpcService: {
                    backendRef: {
                      name: 'tempo-distributor',
                      namespace: this.namespace,
                      port: 4317,
                    },
                  },
                },
              },
              spawnUpstreamSpan: true,
            },
          },
        },
      },
    };
  }

  /** Installs the logs-only OTel Collector. `fullnameOverride` pins the generated Service's name
   * to exactly `otel-logs-collector` regardless of the chart's own naming template, since Task 4's
   * ListenerPolicy references that name directly. */
  async deployLogsCollector() {
    const tempValuesFile = join(tmpdir(), `otel-logs-collector-values-${Date.now()}.yaml`);
    await writeFile(
      tempValuesFile,
      yaml.dump({
        mode: 'deployment',
        fullnameOverride: 'otel-logs-collector',
        image: { repository: 'otel/opentelemetry-collector-k8s' },
        config: this.buildLogsCollectorConfig(),
      }),
      'utf8',
    );
    try {
      await KubernetesHelper.helm([
        'upgrade',
        '-i',
        'otel-logs-collector',
        'open-telemetry/opentelemetry-collector',
        '-n',
        this.namespace,
        '--version',
        this.otelCollectorVersion,
        '--create-namespace',
        '--wait',
        '--timeout',
        '5m',
        '-f',
        tempValuesFile,
      ]);
    } finally {
      try {
        await unlink(tempValuesFile);
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  validate() {
    const missing = [
      !this.grafanaAdminUsername && 'GRAFANA_ADMIN_USERNAME',
      !this.grafanaAdminPassword && 'GRAFANA_ADMIN_PASSWORD',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new Error(
        `telemetry requires the following environment variable(s) to be set: ${missing.join(', ')}.`,
      );
    }
    return true;
  }

  async addHelmRepo(name, url) {
    await CommandRunner.run('helm', ['repo', 'add', name, url], { ignoreError: true });
    await CommandRunner.run('helm', ['repo', 'update', name], { ignoreError: true });
  }

  /** Builds a ConfigMap for one dashboard JSON file. kube-prometheus-stack's grafana-sc-dashboard
   * sidecar watches for ConfigMaps labeled `grafana_dashboard: "1"` across all namespaces and
   * auto-imports each data key ending in `.json` into Grafana - no Grafana API call needed. */
  buildDashboardConfigMap(filename, content) {
    return {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        name: `grafana-dashboard-${basename(filename, extname(filename))}`,
        namespace: this.namespace,
        labels: { [GRAFANA_DASHBOARD_LABEL]: '1' },
      },
      data: { [filename]: content },
    };
  }

  /** Applies every *.json file under dashboards/ as a Grafana dashboard ConfigMap. The directory
   * is an optional drop-in (dashboards aren't required for the stack to work), so a missing or
   * empty one is a no-op rather than an error. */
  async deployDashboards() {
    let filenames;
    try {
      filenames = (await readdir(DASHBOARDS_DIR)).filter(f => f.endsWith('.json'));
    } catch {
      return;
    }
    for (const filename of filenames) {
      const content = await readFile(join(DASHBOARDS_DIR, filename), 'utf8');
      await this.applyResource(this.buildDashboardConfigMap(filename, content));
    }
  }

  async deploy() {
    this.log('Installing observability stack...', 'info');

    await KubernetesHelper.ensureNamespace(this.namespace, this.spinner);

    // node-exporter needs privileged host access (hostNetwork/hostPID/hostPath) to read
    // host-level metrics - a legitimate, well-known exception to Pod Security Standards,
    // not something to design around. Scoped to this one namespace, not a cluster-wide policy
    // change.
    await KubernetesHelper.kubectl([
      'label',
      'namespace',
      this.namespace,
      'pod-security.kubernetes.io/enforce=privileged',
      '--overwrite',
    ]);

    await this.addHelmRepo('grafana', 'https://grafana.github.io/helm-charts');
    await KubernetesHelper.helm([
      'upgrade',
      '-i',
      'tempo',
      'grafana/tempo-distributed',
      '-n',
      this.namespace,
      '--version',
      this.tempoVersion,
      '--create-namespace',
      '--wait',
      '--timeout',
      '5m',
      '--set',
      'traces.otlp.grpc.enabled=true',
    ]);

    await KubernetesHelper.helm([
      'upgrade',
      '-i',
      'loki',
      'grafana/loki',
      '-n',
      this.namespace,
      '--version',
      this.lokiVersion,
      '--create-namespace',
      '--wait',
      '--timeout',
      '5m',
      // The chart's default deploymentMode (SimpleScalable) requires real object storage
      // (bucketNames.chunks/ruler/admin) - this demo kit has none, so run single-binary
      // against local filesystem storage instead.
      '--set',
      'deploymentMode=SingleBinary',
      '--set',
      'singleBinary.replicas=1',
      '--set',
      'loki.storage.type=filesystem',
      '--set',
      'loki.commonConfig.replication_factor=1',
      // No persistence config exists for this demo kit - use the chart's own quick-test
      // schema rather than requiring a real, long-term schema_config definition.
      '--set',
      'loki.useTestSchema=true',
      // The chart's own validation rejects nonzero replicas on both SingleBinary and
      // SimpleScalable targets at once - the latter default to 3 regardless of deploymentMode.
      '--set',
      'read.replicas=0',
      '--set',
      'write.replicas=0',
      '--set',
      'backend.replicas=0',
      // Multi-tenancy auth is on by default, requiring an X-Scope-OrgID header on every
      // query - this demo kit has one tenant, so disable it rather than configure Grafana's
      // datasource to send one.
      '--set',
      'loki.auth_enabled=false',
    ]);

    await this.addHelmRepo(
      'prometheus-community',
      'https://prometheus-community.github.io/helm-charts',
    );
    const lokiDatasourceValuesFile = join(
      tmpdir(),
      `kube-prometheus-stack-values-${Date.now()}.yaml`,
    );
    await writeFile(lokiDatasourceValuesFile, yaml.dump(this.buildLokiDatasourceValues()), 'utf8');
    try {
      await KubernetesHelper.helm([
        'upgrade',
        '-i',
        'kube-prometheus-stack',
        'prometheus-community/kube-prometheus-stack',
        '-n',
        this.namespace,
        '--version',
        this.prometheusStackVersion,
        '--create-namespace',
        '--wait',
        '--timeout',
        '10m',
        '--set-string',
        `grafana.adminUser=${this.grafanaAdminUsername}`,
        '--set-string',
        `grafana.adminPassword=${this.grafanaAdminPassword}`,
        // The chart ships ~30 default dashboards (kubelet, node-exporter, etcd, etc.) as its
        // own ConfigMaps - there's no per-dashboard toggle, only this blanket switch. This demo
        // kit only wants the Envoy/Gloo Gateway dashboards this addon provisions itself.
        '--set',
        'grafana.defaultDashboardsEnabled=false',
        '-f',
        lokiDatasourceValuesFile,
      ]);
    } finally {
      try {
        await unlink(lokiDatasourceValuesFile);
      } catch {
        // Ignore cleanup errors
      }
    }

    await this.addHelmRepo(
      'open-telemetry',
      'https://open-telemetry.github.io/opentelemetry-helm-charts',
    );
    await this.deployLogsCollector();

    await this.deployDashboards();

    await this.applyResource(this.buildGatewayProxyPodMonitor());
    await this.applyResource(this.buildControlPlanePodMonitor());
    await this.applyResource(this.buildTelemetryReferenceGrant());
    await this.applyResource(this.buildGatewayTelemetryPolicy());

    if (this.grafanaHostname) {
      await DedicatedGateway.install({
        name: GRAFANA_GATEWAY_NAME,
        namespace: this.namespace,
        hostname: this.grafanaHostname,
        label: 'Grafana',
        spinner: this.spinner,
      });
      await this.applyResource(
        this.buildHttpRoute({ name: GRAFANA_GATEWAY_NAME, namespace: this.namespace }),
      );
      this.accessHint = `Grafana: https://${this.grafanaHostname}`;
    } else {
      this.accessHint = `Grafana: kubectl port-forward -n ${this.namespace} svc/kube-prometheus-stack-grafana 3000:80`;
    }

    this.log('Observability stack installed successfully', 'success');
  }

  async cleanup() {
    this.log('Cleaning up observability stack...', 'info');
    await this.deleteByLabel('ConfigMap', { [GRAFANA_DASHBOARD_LABEL]: '1' });
    await this.deleteResource('PodMonitor', 'gateway-proxy-metrics');
    await this.deleteResource('PodMonitor', 'kgateway-control-plane-metrics');
    await this.deleteResource('ListenerPolicy', 'skygate-gateway-telemetry', KGATEWAY_NAMESPACE);
    await this.deleteResource('ReferenceGrant', 'allow-kgateway-system-listenerpolicy');
    await this.deleteResource('HTTPRoute', 'grafana');
    await DedicatedGateway.cleanup({ name: GRAFANA_GATEWAY_NAME, namespace: this.namespace });
    for (const release of ['kube-prometheus-stack', 'loki', 'tempo', 'otel-logs-collector']) {
      await KubernetesHelper.helm(['uninstall', release, '-n', this.namespace], {
        ignoreError: true,
      });
    }
    this.log('Observability stack cleaned up', 'success');
  }
}
