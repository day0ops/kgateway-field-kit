import { test, expect, describe } from 'bun:test';
import { envVarsFor, generate, cleanup } from '../../addons/telemetry/runbook.js';

describe('addons/telemetry/runbook.js', () => {
  test('envVarsFor declares the two Grafana admin credentials as required', () => {
    const names = envVarsFor({}).map(v => v.name);
    expect(names.sort()).toEqual(['GRAFANA_ADMIN_PASSWORD', 'GRAFANA_ADMIN_USERNAME']);
  });

  test('generate includes all four helm releases with a Grafana admin placeholder, never a literal credential', async () => {
    const md = await generate({ namespace: 'telemetry', chartVersions: {} });
    expect(md).toContain('grafana/tempo-distributed');
    expect(md).toContain('grafana/loki');
    expect(md).toContain('prometheus-community/kube-prometheus-stack');
    expect(md).toContain('open-telemetry/opentelemetry-collector');
    expect(md).toContain('${GRAFANA_ADMIN_USERNAME}');
    expect(md).toContain('${GRAFANA_ADMIN_PASSWORD}');
  });

  test('generate references the exported chart-version env vars instead of hardcoding the resolved versions', async () => {
    const md = await generate({ namespace: 'telemetry', chartVersions: {} });
    expect(md).toContain('--version ${TEMPO_VERSION}');
    expect(md).toContain('--version ${LOKI_VERSION}');
    expect(md).toContain('--version ${PROMETHEUS_STACK_VERSION}');
    expect(md).toContain('--version ${OTEL_COLLECTOR_VERSION}');
    expect(md).not.toContain('--version 1.61.3');
    expect(md).not.toContain('--version 7.5.0');
    expect(md).not.toContain('--version 93.1.1');
    expect(md).not.toContain('--version 0.127.2');
  });

  test('cleanup uninstalls all four helm releases', () => {
    const md = cleanup({ namespace: 'telemetry' });
    for (const release of ['kube-prometheus-stack', 'loki', 'tempo', 'otel-logs-collector']) {
      expect(md).toContain(`helm uninstall ${release} -n telemetry`);
    }
  });

  test('generate includes the ReferenceGrant the cross-namespace ListenerPolicy backendRefs depend on', async () => {
    const md = await generate({ namespace: 'telemetry', chartVersions: {} });
    expect(md).toContain('kind: ReferenceGrant');
    expect(md).toContain('allow-kgateway-system-listenerpolicy');
    expect(md).toContain('otel-logs-collector');
    expect(md).toContain('tempo-distributor');
  });

  test('generate includes a dedicated Grafana Gateway/HTTPRoute when grafanaHostname is set, and a port-forward fallback when it is not', async () => {
    const withHostname = await generate({
      namespace: 'telemetry',
      chartVersions: {},
      grafanaHostname: 'grafana.example.com',
    });
    expect(withHostname).toContain('grafana.example.com');
    expect(withHostname).toContain('HTTPRoute');
    expect(withHostname).toContain('kube-prometheus-stack-grafana');

    const withoutHostname = await generate({ namespace: 'telemetry', chartVersions: {} });
    expect(withoutHostname).toContain(
      'kubectl port-forward -n telemetry svc/kube-prometheus-stack-grafana 3000:80',
    );
  });
});
