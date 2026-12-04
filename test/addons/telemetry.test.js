import { test, expect, describe, beforeEach, afterEach, spyOn } from 'bun:test';
import yaml from 'js-yaml';
import * as fsp from 'fs/promises';
import { TelemetryFeature } from '../../addons/telemetry/index.js';
import { KubernetesHelper, CommandRunner } from '../../src/lib/common.js';

describe('TelemetryFeature.validate', () => {
  let origUser, origPass;

  beforeEach(() => {
    origUser = process.env.GRAFANA_ADMIN_USERNAME;
    origPass = process.env.GRAFANA_ADMIN_PASSWORD;
    delete process.env.GRAFANA_ADMIN_USERNAME;
    delete process.env.GRAFANA_ADMIN_PASSWORD;
  });

  afterEach(() => {
    if (origUser === undefined) delete process.env.GRAFANA_ADMIN_USERNAME;
    else process.env.GRAFANA_ADMIN_USERNAME = origUser;
    if (origPass === undefined) delete process.env.GRAFANA_ADMIN_PASSWORD;
    else process.env.GRAFANA_ADMIN_PASSWORD = origPass;
  });

  test('throws when Grafana admin credentials are unset', () => {
    const feature = new TelemetryFeature('telemetry', {});
    expect(() => feature.validate()).toThrow(/GRAFANA_ADMIN_USERNAME/);
  });

  test('passes when both are set', () => {
    process.env.GRAFANA_ADMIN_USERNAME = 'admin';
    process.env.GRAFANA_ADMIN_PASSWORD = 'test-password';
    const feature = new TelemetryFeature('telemetry', {});
    expect(feature.validate()).toBe(true);
  });
});

describe('TelemetryFeature chart version resolution', () => {
  test('defaults to the pinned versions with no chartVersions config', () => {
    const feature = new TelemetryFeature('telemetry', {});
    expect(feature.prometheusStackVersion).toBe('93.1.1');
    expect(feature.lokiVersion).toBe('7.5.0');
    expect(feature.tempoVersion).toBe('1.61.3');
  });

  test('chartVersions config overrides the defaults per-chart', () => {
    const feature = new TelemetryFeature('telemetry', {
      chartVersions: { 'kube-prom-stack': { version: '92.0.0' }, loki: { version: '7.4.0' } },
    });
    expect(feature.prometheusStackVersion).toBe('92.0.0');
    expect(feature.lokiVersion).toBe('7.4.0');
    expect(feature.tempoVersion).toBe('1.61.3');
  });
});

describe('TelemetryFeature.buildDashboardConfigMap', () => {
  test('labels the ConfigMap for the grafana-sc-dashboard sidecar and keys data by filename', () => {
    const feature = new TelemetryFeature('telemetry', {});
    const configMap = feature.buildDashboardConfigMap('envoy.json', '{"title":"Envoy"}');
    expect(configMap.kind).toBe('ConfigMap');
    expect(configMap.metadata.name).toBe('grafana-dashboard-envoy');
    expect(configMap.metadata.namespace).toBe('telemetry');
    expect(configMap.metadata.labels).toEqual({ grafana_dashboard: '1' });
    expect(configMap.data).toEqual({ 'envoy.json': '{"title":"Envoy"}' });
  });
});

describe('TelemetryFeature.deployDashboards', () => {
  let originalApplyYaml;
  let calls;

  beforeEach(() => {
    calls = [];
    originalApplyYaml = KubernetesHelper.applyYaml;
    KubernetesHelper.applyYaml = async yamlContent => calls.push(yamlContent);
  });

  afterEach(() => {
    KubernetesHelper.applyYaml = originalApplyYaml;
  });

  test('applies a labeled ConfigMap for every *.json file under dashboards/', async () => {
    const feature = new TelemetryFeature('telemetry', {});
    await feature.deployDashboards();

    expect(calls).toHaveLength(2);
    expect(calls.some(c => c.includes('name: grafana-dashboard-kgateway-envoy'))).toBe(true);
    expect(calls.some(c => c.includes('name: grafana-dashboard-kgateway-control-plane'))).toBe(
      true,
    );
    expect(calls.every(c => c.includes("grafana_dashboard: '1'"))).toBe(true);
  });
});

describe('TelemetryFeature.buildLogsCollectorConfig', () => {
  test('configures a gRPC+HTTP OTLP receiver and an otlphttp exporter to Loki, with only the logs pipeline enabled', () => {
    const feature = new TelemetryFeature('telemetry', {});
    const config = feature.buildLogsCollectorConfig();
    expect(config.receivers.otlp.protocols.grpc.endpoint).toBe('0.0.0.0:4317');
    expect(config.receivers.otlp.protocols.http.endpoint).toBe('0.0.0.0:4318');
    expect(config.exporters['otlphttp/loki'].endpoint).toBe(
      'http://loki.telemetry.svc.cluster.local:3100/otlp',
    );
    expect(config.service.pipelines.logs).toEqual({
      receivers: ['otlp'],
      exporters: ['otlphttp/loki'],
    });
    expect(config.service.pipelines.traces).toBeNull();
    expect(config.service.pipelines.metrics).toBeNull();
  });

  test("the Loki endpoint uses the feature's own namespace, not a hardcoded one", () => {
    const feature = new TelemetryFeature('telemetry', { namespace: 'custom-ns' });
    const config = feature.buildLogsCollectorConfig();
    expect(config.exporters['otlphttp/loki'].endpoint).toBe(
      'http://loki.custom-ns.svc.cluster.local:3100/otlp',
    );
  });
});

describe('TelemetryFeature.buildLokiDatasourceValues', () => {
  test("wires Grafana to this namespace's Loki Service as a proxy-access datasource", () => {
    const feature = new TelemetryFeature('telemetry', {});
    const values = feature.buildLokiDatasourceValues();
    expect(values.grafana.additionalDataSources).toEqual([
      {
        name: 'Loki',
        type: 'loki',
        url: 'http://loki.telemetry.svc.cluster.local:3100',
        access: 'proxy',
      },
    ]);
  });

  test("the Loki URL uses the feature's own namespace, not a hardcoded one", () => {
    const feature = new TelemetryFeature('telemetry', { namespace: 'custom-ns' });
    const values = feature.buildLokiDatasourceValues();
    expect(values.grafana.additionalDataSources[0].url).toBe(
      'http://loki.custom-ns.svc.cluster.local:3100',
    );
  });
});

describe('TelemetryFeature.buildGatewayProxyPodMonitor / buildControlPlanePodMonitor', () => {
  test('gateway proxy PodMonitor selects every gateway-proxy pod cluster-wide, labeled for the Prometheus Operator', () => {
    const feature = new TelemetryFeature('telemetry', {});
    const pm = feature.buildGatewayProxyPodMonitor();
    expect(pm.kind).toBe('PodMonitor');
    expect(pm.metadata.name).toBe('gateway-proxy-metrics');
    expect(pm.metadata.namespace).toBe('telemetry');
    expect(pm.metadata.labels).toEqual({ release: 'kube-prometheus-stack' });
    expect(pm.spec.namespaceSelector).toEqual({ any: true });
    expect(pm.spec.selector).toEqual({ matchLabels: { kgateway: 'kube-gateway' } });
    expect(pm.spec.podMetricsEndpoints).toEqual([
      { port: 'http-monitoring', path: '/metrics', honorLabels: true },
    ]);
  });

  test('control-plane PodMonitor selects the control-plane pod, labeled for the Prometheus Operator', () => {
    const feature = new TelemetryFeature('telemetry', {});
    const pm = feature.buildControlPlanePodMonitor();
    expect(pm.kind).toBe('PodMonitor');
    expect(pm.metadata.name).toBe('kgateway-control-plane-metrics');
    expect(pm.metadata.labels).toEqual({ release: 'kube-prometheus-stack' });
    expect(pm.spec.namespaceSelector).toEqual({ any: true });
    expect(pm.spec.selector).toEqual({ matchLabels: { kgateway: 'kgateway' } });
    expect(pm.spec.podMetricsEndpoints).toEqual([
      { port: 'metrics', path: '/metrics', honorLabels: true },
    ]);
  });
});

describe('TelemetryFeature.buildTelemetryReferenceGrant / buildGatewayTelemetryPolicy', () => {
  test('ReferenceGrant authorizes kgateway-system ListenerPolicies to reference only the logs collector and tracing Services in telemetry', () => {
    const feature = new TelemetryFeature('telemetry', {});
    const grant = feature.buildTelemetryReferenceGrant();
    expect(grant.kind).toBe('ReferenceGrant');
    expect(grant.metadata.namespace).toBe('telemetry');
    expect(grant.spec.from).toEqual([
      { group: 'gateway.kgateway.dev', kind: 'ListenerPolicy', namespace: 'kgateway-system' },
    ]);
    expect(grant.spec.to).toEqual([
      { group: '', kind: 'Service', name: 'otel-logs-collector' },
      { group: '', kind: 'Service', name: 'tempo-distributor' },
    ]);
  });

  test("ListenerPolicy lives in kgateway-system (not the feature's own namespace) and targets skygate-gateway", () => {
    const feature = new TelemetryFeature('telemetry', {});
    const policy = feature.buildGatewayTelemetryPolicy();
    expect(policy.kind).toBe('ListenerPolicy');
    expect(policy.metadata.namespace).toBe('kgateway-system');
    expect(policy.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'Gateway', name: 'skygate-gateway' },
    ]);
  });

  test('ListenerPolicy tracing sink points at tempo-distributor', () => {
    const feature = new TelemetryFeature('telemetry', {});
    const policy = feature.buildGatewayTelemetryPolicy();
    const tracing = policy.spec.default.httpSettings.tracing;
    expect(tracing.provider.openTelemetry.grpcService.backendRef).toEqual({
      name: 'tempo-distributor',
      namespace: 'telemetry',
      port: 4317,
    });
    expect(tracing.spawnUpstreamSpan).toBe(true);
  });

  test('ListenerPolicy access log sink points at the logs collector and includes Portal app-metadata and timing/size attributes', () => {
    const feature = new TelemetryFeature('telemetry', {});
    const policy = feature.buildGatewayTelemetryPolicy();
    const [accessLog] = policy.spec.default.httpSettings.accessLog;
    expect(accessLog.openTelemetry.grpcService.backendRef).toEqual({
      name: 'otel-logs-collector',
      namespace: 'telemetry',
      port: 4317,
    });
    expect(accessLog.openTelemetry.grpcService.logName).toBe('skygate-gateway-access-logs');

    const attrs = Object.fromEntries(
      accessLog.openTelemetry.attributes.values.map(v => [v.key, v.value.stringValue]),
    );
    expect(attrs.duration_ms).toBe('%DURATION%');
    expect(attrs.request_duration_ms).toBe('%REQUEST_DURATION%');
    expect(attrs.response_duration_ms).toBe('%RESPONSE_DURATION%');
    expect(attrs.response_tx_duration_ms).toBe('%RESPONSE_TX_DURATION%');
    expect(attrs.bytes_received).toBe('%BYTES_RECEIVED%');
    expect(attrs.bytes_sent).toBe('%BYTES_SENT%');
    expect(attrs.response_code).toBe('%RESPONSE_CODE%');
    expect(attrs.response_flags).toBe('%RESPONSE_FLAGS%');
    expect(attrs.application_id).toBe(
      '%DYNAMIC_METADATA(envoy.filters.http.ext_authz:portalApiKeyAuth:application_id)%',
    );
    expect(attrs.application_name).toBe(
      '%DYNAMIC_METADATA(envoy.filters.http.ext_authz:portalApiKeyAuth:application_name)%',
    );
    expect(attrs.tier).toBe(
      '%DYNAMIC_METADATA(envoy.filters.http.ext_authz:portalApiKeyAuth:customMetadata:tier)%',
    );
    expect(accessLog.openTelemetry.attributes.values).toHaveLength(23);
  });
});

describe('TelemetryFeature.deploy / cleanup observability wiring', () => {
  let originalEnsureNamespace, originalKubectl, originalHelm, originalApplyYaml, originalCommandRun;
  let calls;
  let writeFileSpy, unlinkSpy;

  beforeEach(() => {
    calls = [];
    originalEnsureNamespace = KubernetesHelper.ensureNamespace;
    originalKubectl = KubernetesHelper.kubectl;
    originalHelm = KubernetesHelper.helm;
    originalApplyYaml = KubernetesHelper.applyYaml;
    originalCommandRun = CommandRunner.run;
    KubernetesHelper.ensureNamespace = async () => {};
    KubernetesHelper.kubectl = async args => calls.push(['kubectl', args]);
    KubernetesHelper.helm = async (args, opts) => calls.push(['helm', args, opts]);
    KubernetesHelper.applyYaml = async yamlContent => calls.push(['applyYaml', yamlContent]);
    CommandRunner.run = async (...args) => calls.push(['commandRunner', args]);

    writeFileSpy = spyOn(fsp, 'writeFile').mockImplementation(async (path, content) => {
      calls.push(['writeFile', path, content]);
    });
    unlinkSpy = spyOn(fsp, 'unlink').mockImplementation(async path => {
      calls.push(['unlink', path]);
    });
  });

  afterEach(() => {
    KubernetesHelper.ensureNamespace = originalEnsureNamespace;
    KubernetesHelper.kubectl = originalKubectl;
    KubernetesHelper.helm = originalHelm;
    KubernetesHelper.applyYaml = originalApplyYaml;
    CommandRunner.run = originalCommandRun;
    writeFileSpy.mockRestore();
    unlinkSpy.mockRestore();
  });

  test('deploy applies both PodMonitors', async () => {
    const feature = new TelemetryFeature('telemetry', {});
    await feature.deploy();
    const applied = calls.filter(c => c[0] === 'applyYaml').map(c => c[1]);
    expect(
      applied.some(
        y => y.includes('kind: PodMonitor') && y.includes('name: gateway-proxy-metrics'),
      ),
    ).toBe(true);
    expect(
      applied.some(
        y => y.includes('kind: PodMonitor') && y.includes('name: kgateway-control-plane-metrics'),
      ),
    ).toBe(true);
  });

  test('cleanup deletes both PodMonitors', async () => {
    const feature = new TelemetryFeature('telemetry', {});
    await feature.cleanup();
    const deletes = calls.filter(c => c[0] === 'kubectl' && c[1][0] === 'delete').map(c => c[1]);
    expect(
      deletes.some(args => args.includes('PodMonitor') && args.includes('gateway-proxy-metrics')),
    ).toBe(true);
    expect(
      deletes.some(
        args => args.includes('PodMonitor') && args.includes('kgateway-control-plane-metrics'),
      ),
    ).toBe(true);
  });

  test("disables kube-prometheus-stack's bundled default dashboards, so only this addon's own dashboards exist", async () => {
    const feature = new TelemetryFeature('telemetry', {});
    await feature.deploy();
    const promStackCall = calls.find(
      c =>
        c[0] === 'helm' &&
        c[1].includes('kube-prometheus-stack') &&
        c[1].includes('prometheus-community/kube-prometheus-stack'),
    );
    expect(promStackCall[1]).toContain('grafana.defaultDashboardsEnabled=false');
  });

  test("enables Tempo's native OTLP/gRPC receiver via a Helm value", async () => {
    const feature = new TelemetryFeature('telemetry', {});
    await feature.deploy();
    const tempoCall = calls.find(
      c => c[0] === 'helm' && c[1].includes('tempo') && c[1].includes('grafana/tempo-distributed'),
    );
    expect(tempoCall[1]).toContain('traces.otlp.grpc.enabled=true');
  });

  test("disables Loki's multi-tenancy auth, so Grafana can query it without a tenant header", async () => {
    const feature = new TelemetryFeature('telemetry', {});
    await feature.deploy();
    const lokiCall = calls.find(
      c => c[0] === 'helm' && c[1].includes('loki') && c[1].includes('grafana/loki'),
    );
    expect(lokiCall[1]).toContain('loki.auth_enabled=false');
  });

  test('installs kube-prometheus-stack with the Loki datasource written to a temp values file', async () => {
    const feature = new TelemetryFeature('telemetry', {});
    await feature.deploy();

    const helmCall = calls.find(
      c => c[0] === 'helm' && c[1].includes('prometheus-community/kube-prometheus-stack'),
    );
    expect(helmCall).toBeDefined();

    const fIndex = helmCall[1].indexOf('-f');
    const valuesFilePath = helmCall[1][fIndex + 1];

    const writeFileCall = calls.find(c => c[0] === 'writeFile' && c[1] === valuesFilePath);
    expect(writeFileCall).toBeDefined();
    expect(yaml.load(writeFileCall[2])).toEqual(feature.buildLokiDatasourceValues());

    const unlinkCall = calls.find(c => c[0] === 'unlink' && c[1] === valuesFilePath);
    expect(unlinkCall).toBeDefined();
  });

  test('installs the logs-only OTel Collector with the built config written to a temp values file', async () => {
    const feature = new TelemetryFeature('telemetry', {});
    await feature.deploy();

    const helmCall = calls.find(c => c[0] === 'helm' && c[1].includes('otel-logs-collector'));
    expect(helmCall).toBeDefined();
    expect(helmCall[1]).toContain('open-telemetry/opentelemetry-collector');

    const fIndex = helmCall[1].indexOf('-f');
    const valuesFilePath = helmCall[1][fIndex + 1];

    const writeFileCall = calls.find(c => c[0] === 'writeFile' && c[1] === valuesFilePath);
    expect(writeFileCall).toBeDefined();
    const written = yaml.load(writeFileCall[2]);
    expect(written).toEqual({
      mode: 'deployment',
      fullnameOverride: 'otel-logs-collector',
      image: { repository: 'otel/opentelemetry-collector-k8s' },
      config: feature.buildLogsCollectorConfig(),
    });

    const unlinkCall = calls.find(c => c[0] === 'unlink' && c[1] === valuesFilePath);
    expect(unlinkCall).toBeDefined();
  });

  test('still removes the temp values file when the Helm install fails', async () => {
    KubernetesHelper.helm = async args => {
      calls.push(['helm', args]);
      if (args.includes('otel-logs-collector')) throw new Error('helm install failed');
    };
    const feature = new TelemetryFeature('telemetry', {});
    await expect(feature.deploy()).rejects.toThrow('helm install failed');

    const helmCall = calls.find(c => c[0] === 'helm' && c[1].includes('otel-logs-collector'));
    const fIndex = helmCall[1].indexOf('-f');
    const valuesFilePath = helmCall[1][fIndex + 1];

    const unlinkCall = calls.find(c => c[0] === 'unlink' && c[1] === valuesFilePath);
    expect(unlinkCall).toBeDefined();
  });

  test('cleanup uninstalls the logs collector release', async () => {
    const feature = new TelemetryFeature('telemetry', {});
    await feature.cleanup();
    const uninstalls = calls.filter(c => c[0] === 'helm' && c[1][0] === 'uninstall').map(c => c[1]);
    expect(uninstalls.some(args => args.includes('otel-logs-collector'))).toBe(true);
  });

  test('deploy applies the ReferenceGrant and the ListenerPolicy', async () => {
    const feature = new TelemetryFeature('telemetry', {});
    await feature.deploy();
    const applied = calls.filter(c => c[0] === 'applyYaml').map(c => c[1]);
    expect(applied.some(y => y.includes('kind: ReferenceGrant'))).toBe(true);
    expect(
      applied.some(
        y => y.includes('kind: ListenerPolicy') && y.includes('name: skygate-gateway-telemetry'),
      ),
    ).toBe(true);
  });

  test('cleanup deletes the ReferenceGrant and the ListenerPolicy from kgateway-system', async () => {
    const feature = new TelemetryFeature('telemetry', {});
    await feature.cleanup();
    const deletes = calls.filter(c => c[0] === 'kubectl' && c[1][0] === 'delete').map(c => c[1]);
    expect(deletes.some(args => args.includes('ReferenceGrant'))).toBe(true);
    expect(
      deletes.some(
        args =>
          args.includes('ListenerPolicy') &&
          args.includes('skygate-gateway-telemetry') &&
          args.includes('kgateway-system'),
      ),
    ).toBe(true);
  });
});
