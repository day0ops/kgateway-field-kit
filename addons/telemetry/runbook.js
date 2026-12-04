import yaml from 'js-yaml';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

const PROMETHEUS_STACK_VERSION = '93.1.1';
const LOKI_VERSION = '7.5.0';
const TEMPO_DISTRIBUTED_VERSION = '1.61.3';
const OTEL_COLLECTOR_VERSION = '0.127.2';
const KGATEWAY_NAMESPACE = process.env.KGATEWAY_NAMESPACE || 'kgateway-system';
const GRAFANA_GATEWAY_NAME = 'grafana-gateway';

function dumpYaml(resource) {
  return yaml.dump(resource, { lineWidth: -1, indent: 2 }).trimEnd();
}

/**
 * Environment variables this addon's real install references, for the runbook's prerequisites
 * section. Mirrors TelemetryFeature#validate() in addons/telemetry/index.js - both required.
 * @param {object} _cfg - resolved addon config (unused).
 * @returns {Array<{name: string, required: boolean, description: string}>}
 */
export function envVarsFor(_cfg) {
  return [
    { name: 'GRAFANA_ADMIN_USERNAME', required: true, description: 'Grafana admin username' },
    { name: 'GRAFANA_ADMIN_PASSWORD', required: true, description: 'Grafana admin password' },
  ];
}

/**
 * Values this addon contributes to the runbook's exported version/config block.
 * @param {object} cfg - resolved addon config.
 * @returns {Array<{key: string, value: string, group: string}>}
 */
export function envExportsFor(cfg) {
  const chartVersions = cfg.chartVersions || {};
  return [
    {
      key: 'PROMETHEUS_STACK_VERSION',
      value: chartVersions['kube-prom-stack']?.version || PROMETHEUS_STACK_VERSION,
      group: 'versions',
    },
    { key: 'LOKI_VERSION', value: chartVersions.loki?.version || LOKI_VERSION, group: 'versions' },
    {
      key: 'TEMPO_VERSION',
      value: chartVersions.tempo?.version || TEMPO_DISTRIBUTED_VERSION,
      group: 'versions',
    },
    {
      key: 'OTEL_COLLECTOR_VERSION',
      value: chartVersions['otel-collector']?.version || OTEL_COLLECTOR_VERSION,
      group: 'versions',
    },
  ];
}

/** Same PodMonitor as TelemetryFeature#buildGatewayProxyPodMonitor() - selects every
 * gateway-proxy pod cluster-wide via its kgateway-managed label. */
function buildGatewayProxyPodMonitor(namespace) {
  return {
    apiVersion: 'monitoring.coreos.com/v1',
    kind: 'PodMonitor',
    metadata: {
      name: 'gateway-proxy-metrics',
      namespace,
      labels: { release: 'kube-prometheus-stack' },
    },
    spec: {
      namespaceSelector: { any: true },
      selector: { matchLabels: { kgateway: 'kube-gateway' } },
      podMetricsEndpoints: [{ port: 'http-monitoring', path: '/metrics', honorLabels: true }],
    },
  };
}

/** Same PodMonitor as TelemetryFeature#buildControlPlanePodMonitor() - selects the kgateway control-plane pod. */
function buildControlPlanePodMonitor(namespace) {
  return {
    apiVersion: 'monitoring.coreos.com/v1',
    kind: 'PodMonitor',
    metadata: {
      name: 'kgateway-control-plane-metrics',
      namespace,
      labels: { release: 'kube-prometheus-stack' },
    },
    spec: {
      namespaceSelector: { any: true },
      selector: { matchLabels: { kgateway: 'kgateway' } },
      podMetricsEndpoints: [{ port: 'metrics', path: '/metrics', honorLabels: true }],
    },
  };
}

/** Same ReferenceGrant as TelemetryFeature#buildTelemetryReferenceGrant() - authorizes the
 * kgateway-system ListenerPolicy below to reference the tempo-distributor/otel-logs-collector
 * Services in this namespace. Required: ListenerPolicy's targetRefs are same-namespace-only, but
 * its backendRefs cross namespaces, which needs this grant - without it the policy applies with
 * no error and silently does nothing. */
function buildTelemetryReferenceGrant(namespace) {
  return {
    apiVersion: 'gateway.networking.k8s.io/v1beta1',
    kind: 'ReferenceGrant',
    metadata: { name: 'allow-kgateway-system-listenerpolicy', namespace },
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

/** Same HTTPRoute as TelemetryFeature#buildHttpRoute() - fronts Grafana's Service through its
 * dedicated Gateway. */
function buildGrafanaHttpRoute(namespace, hostname) {
  return {
    apiVersion: 'gateway.networking.k8s.io/v1',
    kind: 'HTTPRoute',
    metadata: { name: 'grafana', namespace },
    spec: {
      parentRefs: [{ name: GRAFANA_GATEWAY_NAME, namespace }],
      hostnames: [hostname],
      rules: [{ backendRefs: [{ name: 'kube-prometheus-stack-grafana', namespace, port: 80 }] }],
    },
  };
}

/** Same ListenerPolicy as TelemetryFeature#buildGatewayTelemetryPolicy() - wires access logs and
 * tracing onto skygate-gateway, the Gateway every usecase's traffic flows through. */
function buildGatewayTelemetryPolicy(namespace) {
  const metadataPath = key => `envoy.filters.http.ext_authz:portalApiKeyAuth:${key}`;
  const attr = (key, value) => ({ key, value: { stringValue: value } });

  return {
    apiVersion: 'gateway.kgateway.dev/v1alpha1',
    kind: 'ListenerPolicy',
    metadata: { name: 'skygate-gateway-telemetry', namespace: KGATEWAY_NAMESPACE },
    spec: {
      targetRefs: [
        { group: 'gateway.networking.k8s.io', kind: 'Gateway', name: 'skygate-gateway' },
      ],
      default: {
        httpSettings: {
          accessLog: [
            {
              openTelemetry: {
                grpcService: {
                  backendRef: { name: 'otel-logs-collector', namespace, port: 4317 },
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
                    attr('application_id', `%DYNAMIC_METADATA(${metadataPath('application_id')})%`),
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
                grpcService: { backendRef: { name: 'tempo-distributor', namespace, port: 4317 } },
              },
            },
            spawnUpstreamSpan: true,
          },
        },
      },
    },
  };
}

/** Same OTel Collector config as TelemetryFeature#buildLogsCollectorConfig() - a logs-only
 * pipeline bridging Envoy's gRPC-only OTel access-log export to Loki's HTTP-only OTLP endpoint. */
function buildLogsCollectorConfig(namespace) {
  return {
    receivers: {
      otlp: {
        protocols: { grpc: { endpoint: '0.0.0.0:4317' }, http: { endpoint: '0.0.0.0:4318' } },
      },
    },
    exporters: {
      'otlphttp/loki': { endpoint: `http://loki.${namespace}.svc.cluster.local:3100/otlp` },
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

/**
 * Renders the markdown install steps for telemetry, mirroring TelemetryFeature#deploy() in
 * addons/telemetry/index.js. Never embeds a literal Grafana admin credential - always rendered
 * as ${GRAFANA_ADMIN_USERNAME}/${GRAFANA_ADMIN_PASSWORD} placeholders.
 * @param {object} cfg - resolved addon config (namespace, chartVersions).
 * @returns {Promise<string>}
 */
export async function generate(cfg) {
  const namespace = cfg.namespace || 'telemetry';

  const lines = [
    '### telemetry',
    '',
    // node-exporter needs privileged host access (hostNetwork/hostPID/hostPath) to read
    // host-level metrics - the namespace must be labeled before any chart installs it.
    'Create the namespace and allow the privileged pod security level node-exporter needs:',
    '',
    '```bash',
    `kubectl create namespace ${namespace} --dry-run=client -o yaml | kubectl apply -f -`,
    `kubectl label namespace ${namespace} pod-security.kubernetes.io/enforce=privileged --overwrite`,
    '```',
    '',
    'Add the Helm repos:',
    '',
    '```bash',
    'helm repo add grafana https://grafana.github.io/helm-charts',
    'helm repo update grafana',
    '',
    'helm repo add prometheus-community https://prometheus-community.github.io/helm-charts',
    'helm repo update prometheus-community',
    '',
    'helm repo add open-telemetry https://open-telemetry.github.io/opentelemetry-helm-charts',
    'helm repo update open-telemetry',
    '```',
    '',
    'Install Tempo (traces):',
    '',
    '```bash',
    `helm upgrade -i tempo grafana/tempo-distributed -n ${namespace} \\`,
    '  --version ${TEMPO_VERSION} \\',
    '  --create-namespace --wait --timeout 5m \\',
    '  --set traces.otlp.grpc.enabled=true',
    '```',
    '',
    'Install Loki (logs, single-binary against local filesystem storage - this demo kit has no object storage, and the chart rejects nonzero replicas on both SingleBinary and SimpleScalable targets at once):',
    '',
    '```bash',
    `helm upgrade -i loki grafana/loki -n ${namespace} \\`,
    '  --version ${LOKI_VERSION} \\',
    '  --create-namespace --wait --timeout 5m \\',
    '  --set deploymentMode=SingleBinary \\',
    '  --set singleBinary.replicas=1 \\',
    '  --set loki.storage.type=filesystem \\',
    '  --set loki.commonConfig.replication_factor=1 \\',
    '  --set loki.useTestSchema=true \\',
    '  --set read.replicas=0 \\',
    '  --set write.replicas=0 \\',
    '  --set backend.replicas=0 \\',
    '  --set loki.auth_enabled=false',
    '```',
    '',
    "Install kube-prometheus-stack (Prometheus + Grafana), wiring Loki up as a Grafana datasource and disabling the chart's ~30 bundled dashboards (this demo kit only wants the Envoy/kgateway dashboards provisioned below). Save the values file referenced by `-f`:",
    '',
    '```bash',
    "cat > kube-prometheus-stack-values.yaml <<'EOF'",
    dumpYaml({
      grafana: {
        additionalDataSources: [
          {
            name: 'Loki',
            type: 'loki',
            url: `http://loki.${namespace}.svc.cluster.local:3100`,
            access: 'proxy',
          },
        ],
      },
    }),
    'EOF',
    '```',
    '',
    '```bash',
    `helm upgrade -i kube-prometheus-stack prometheus-community/kube-prometheus-stack -n ${namespace} \\`,
    '  --version ${PROMETHEUS_STACK_VERSION} \\',
    '  --create-namespace --wait --timeout 10m \\',
    '  --set-string grafana.adminUser=${GRAFANA_ADMIN_USERNAME} \\',
    '  --set-string grafana.adminPassword=${GRAFANA_ADMIN_PASSWORD} \\',
    '  --set grafana.defaultDashboardsEnabled=false \\',
    '  -f kube-prometheus-stack-values.yaml',
    '```',
    '',
    "Install the logs-only OTel Collector (bridges Envoy's gRPC-only OTel access-log export to Loki's HTTP-only OTLP ingestion endpoint; `fullnameOverride` pins the Service name to exactly `otel-logs-collector`, which the ListenerPolicy below references directly). Save the values file referenced by `-f`:",
    '',
    '```bash',
    "cat > otel-logs-collector-values.yaml <<'EOF'",
    dumpYaml({
      mode: 'deployment',
      fullnameOverride: 'otel-logs-collector',
      image: { repository: 'otel/opentelemetry-collector-k8s' },
      config: buildLogsCollectorConfig(namespace),
    }),
    'EOF',
    '```',
    '',
    '```bash',
    `helm upgrade -i otel-logs-collector open-telemetry/opentelemetry-collector -n ${namespace} \\`,
    '  --version ${OTEL_COLLECTOR_VERSION} \\',
    '  --create-namespace --wait --timeout 5m \\',
    '  -f otel-logs-collector-values.yaml',
    '```',
    '',
    'Apply the PodMonitors scraping gateway-proxy and kgateway control-plane metrics:',
    '',
    '```yaml',
    dumpYaml(buildGatewayProxyPodMonitor(namespace)),
    '---',
    dumpYaml(buildControlPlanePodMonitor(namespace)),
    '```',
    '',
    'Apply the ReferenceGrant authorizing the kgateway-system ListenerPolicy below to reach the otel-logs-collector/tempo-distributor Services in this namespace (without it, the ListenerPolicy applies with no error but its cross-namespace backendRefs silently do nothing):',
    '',
    '```yaml',
    dumpYaml(buildTelemetryReferenceGrant(namespace)),
    '```',
    '',
    'Apply the ListenerPolicy wiring access logs and tracing onto skygate-gateway:',
    '',
    '```yaml',
    dumpYaml(buildGatewayTelemetryPolicy(namespace)),
    '```',
    '',
  ];

  if (cfg.grafanaHostname) {
    const gateway = DedicatedGateway.build({
      name: GRAFANA_GATEWAY_NAME,
      namespace,
      hostname: cfg.grafanaHostname,
    });
    lines.push(
      'Front Grafana with its own TLS Gateway:',
      '',
      '```yaml',
      yaml.dump(gateway, { lineWidth: -1, indent: 2 }).trimEnd(),
      '---',
      dumpYaml(buildGrafanaHttpRoute(namespace, cfg.grafanaHostname)),
      '```',
    );
  } else {
    lines.push(
      'Access Grafana via port-forward (no grafanaHostname configured):',
      '',
      '```bash',
      `kubectl port-forward -n ${namespace} svc/kube-prometheus-stack-grafana 3000:80`,
      '```',
    );
  }

  return lines.join('\n') + '\n';
}

/**
 * Renders the markdown cleanup steps for telemetry, mirroring TelemetryFeature#cleanup() in
 * addons/telemetry/index.js.
 * @param {object} cfg - resolved addon config (namespace).
 * @returns {string}
 */
export function cleanup(cfg) {
  const namespace = cfg.namespace || 'telemetry';
  return [
    '### telemetry',
    '',
    '```bash',
    `kubectl delete configmap -n ${namespace} -l grafana_dashboard=1 --ignore-not-found=true`,
    `kubectl delete podmonitor gateway-proxy-metrics kgateway-control-plane-metrics -n ${namespace} --ignore-not-found=true`,
    `kubectl delete listenerpolicy skygate-gateway-telemetry -n ${KGATEWAY_NAMESPACE} --ignore-not-found=true`,
    `kubectl delete referencegrant allow-kgateway-system-listenerpolicy -n ${namespace} --ignore-not-found=true`,
    `kubectl delete httproute grafana -n ${namespace} --ignore-not-found=true`,
    `kubectl delete gateway grafana-gateway -n ${namespace} --ignore-not-found=true`,
    `helm uninstall kube-prometheus-stack -n ${namespace}`,
    `helm uninstall loki -n ${namespace}`,
    `helm uninstall tempo -n ${namespace}`,
    `helm uninstall otel-logs-collector -n ${namespace}`,
    '```',
    '',
  ].join('\n');
}
