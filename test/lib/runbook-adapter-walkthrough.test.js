import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { WalkthroughManager } from '../../src/lib/walkthroughs.js';
import { EnvironmentManager } from '../../src/lib/environment.js';
import { WalkthroughAdapter } from '../../src/lib/runbook-adapters/walkthrough.js';
import { execaSync } from 'execa';

class FakeRouteFeature extends Feature {
  async deploy() {
    await this.applyResource({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: this.config.instanceName || 'fake' },
    });
  }

  async cleanup() {}
}

let originalFeatures;
beforeEach(() => {
  originalFeatures = FeatureManager.features;
  FeatureManager.features = new Map();
  FeatureManager.register('fake-route', FakeRouteFeature);
});
afterEach(() => {
  FeatureManager.features = originalFeatures;
});

function writeWalkthrough(root, yamlBody) {
  const dir = join(root, 'config', 'walkthroughs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'demo.yaml'), yamlBody);
}

describe('WalkthroughAdapter.generate', () => {
  let origDir, origEnvDir, root;
  beforeEach(() => {
    origDir = WalkthroughManager.WALKTHROUGHS_DIR;
    origEnvDir = EnvironmentManager.ENVIRONMENTS_DIR;
  });
  afterEach(() => {
    WalkthroughManager.WALKTHROUGHS_DIR = origDir;
    EnvironmentManager.ENVIRONMENTS_DIR = origEnvDir;
    rmSync(root, { recursive: true, force: true });
  });

  test("renders preProvision features and each screen's setup/narration/steps in order", async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  preProvision:',
        '    - name: fake-route',
        '      config: { instanceName: pre }',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: Shows the basic route.',
        '      setup:',
        '        - name: fake-route',
        '          config: { instanceName: one }',
        '      steps:',
        '        - kind: http',
        '          label: GET /v1/flights',
        '          method: GET',
        '          url: https://example.test/v1/flights',
        '          expectStatus: 200',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md.indexOf('kind: ConfigMap')).toBeGreaterThanOrEqual(0);
    expect(md).toContain('Screen One');
    expect(md).toContain('Shows the basic route.');
    expect(md).toContain('Expected response: `HTTP 200`.');
    expect(md).toContain('curl -X GET "https://example.test/v1/flights"');
    expect(md.indexOf('Screen One')).toBeGreaterThan(md.indexOf('kind: ConfigMap'));
  });

  test('double-quotes curl URLs and headers so an exported ${PLACEHOLDER} expands in the shell', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-quoting-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: s1',
        '      title: S1',
        '      narration: x',
        '      steps:',
        "        - { kind: http, label: Check, url: 'https://${DOMAINS_APP_SKYGATE}/v1/flights', headers: { x-host: '${DOMAINS_APP_SKYGATE}' } }",
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('curl -X GET "https://${DOMAINS_APP_SKYGATE}/v1/flights"');
    expect(md).toContain('-H "x-host: ${DOMAINS_APP_SKYGATE}"');
    expect(md).not.toContain("'https://${DOMAINS_APP_SKYGATE}");
  });

  test('renders screen titles at the requested heading level, H2 by default', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-heading-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps: []',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    expect(await WalkthroughAdapter.generate('demo', 0, root)).toMatch(/^## Screen One$/m);
    const nested = await WalkthroughAdapter.generate('demo', 0, root, 4);
    expect(nested).toMatch(/^#### Screen One$/m);
    expect(nested).not.toMatch(/^##? Screen One$/m);
  });

  test('escapes raw HTML in step labels, screen titles and narration so they stay literal text', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-escape-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: s',
        '      title: "Title <b>x</b>"',
        '      narration: "Prose <img src=x> and `<kept>` code."',
        '      steps:',
        '        - kind: http',
        '          label: "XSS: q=<script>alert(1)</script> (blocked)"',
        '          url: http://example.com/',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('**XSS: q=\\<script>alert(1)\\</script> (blocked)**');
    expect(md).toContain('## Title \\<b>x\\</b>');
    expect(md).toContain('Prose \\<img src=x> and `<kept>` code.');
  });

  test('a credential-bearing http step sends a bearer token variable, never a live token or hardcoded demo password', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-cred-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: http',
        '          label: Authenticated',
        '          method: GET',
        '          url: https://example.test/v1/flights',
        '          credential: demo-viewer',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('Authorization: Bearer ${DEMO_VIEWER_TOKEN}');
    expect(md).not.toContain('<token>');
    expect(md).not.toContain('demo-viewer-pw');
    expect(md).not.toContain('demo-admin-pw');
  });

  test('an OIDC credential renders a password-grant login that sets its token variable before the first curl', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-login-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  credentials:',
        '    demo-viewer:',
        '      clientId: skygate',
        '      issuerUrl: https://idp.example.test/realms/demo',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - { kind: http, label: One, url: "https://example.test/a", credential: demo-viewer }',
        '        - { kind: http, label: Two, url: "https://example.test/b", credential: demo-viewer }',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md.split('export DEMO_VIEWER_TOKEN=').length - 1).toBe(1);
    expect(md).toContain('https://idp.example.test/realms/demo/protocol/openid-connect/token');
    expect(md).toContain('--data-urlencode "password=${WALKTHROUGH_DEMO_VIEWER_PASSWORD}"');
    expect(md.indexOf('export DEMO_VIEWER_TOKEN=')).toBeLessThan(md.indexOf('**One**'));
  });

  test('labels and narration describe the password login the runbook runs, not a browser login', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-label-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: s',
        '      title: S',
        '      narration: A real browser login gets one.',
        '      steps:',
        '        - { kind: http, label: Valid token (browser login), url: "https://example.test/a" }',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');
    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('**Valid token (login)**');
    expect(md).toContain('A real login gets one.');
    expect(md).not.toContain('browser login');
  });

  test('a {{vars.NAME}} templated header value renders as the ${NAME} shell variable, never the raw engine syntax', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-vars-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        "        - { kind: http, label: Authenticated, method: GET, url: 'https://example.test/v1/flights', headers: { x-api-key: '{{vars.apiKey}}' } }",
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('-H "x-api-key: ${API_KEY}"');
    expect(md).not.toContain('{{vars.apiKey}}');
  });

  test('renders --resolve, -k, --cert/--key, and -d for an http step', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-mtls-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: http',
        '          label: mTLS test',
        '          method: POST',
        '          url: https://tour.kgw-poc.test/post',
        "          resolve: 'tour.kgw-poc.test:443:<LB-IP>'",
        '          insecure: true',
        '          clientCertRef: client.crt',
        '          clientKeyRef: client.key',
        '          body: \'{"hello":"world"}\'',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('--resolve "tour.kgw-poc.test:443:<LB-IP>"');
    expect(md).toContain('-k');
    expect(md).toContain('--cert client.crt --key client.key');
    expect(md).toContain(`-d '{"hello":"world"}'`);
  });

  test('a local-jwt credential renders as the ${TOKEN} the reader minted, never a login placeholder', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-local-jwt-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  credentials:',
        '    tour-jwt: { type: local-jwt, secretName: s, issuer: i, keyId: k }',
        '  screens:',
        '    - name: one',
        '      title: One',
        '      narration: x',
        '      steps:',
        '        - kind: http',
        '          label: Valid token',
        '          url: https://a.example.test/get',
        '          credential: tour-jwt',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('-H "Authorization: Bearer ${TOKEN}"');
    expect(md).toContain('Sends the access token held in `${TOKEN}`.');
    expect(md).not.toContain('<token>');
    expect(md).not.toContain('browser login');
  });

  test('a step URL curl would reject as malformed (unencoded spaces or quotes) fails at render time, not demo time', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-bad-url-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: one',
        '      title: One',
        '      narration: x',
        '      steps:',
        '        - kind: http',
        '          label: SQLi',
        `          url: "https://a.example.test/get?id=1' OR '1'='1"`,
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    await expect(WalkthroughAdapter.generate('demo', 0, root)).rejects.toThrow(
      /Step 'SQLi' URL must be URL-encoded/,
    );
  });

  test('a bodyBytes step renders a -d expression that expands to exactly that many bytes in a shell', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-body-bytes-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: one',
        '      title: One',
        '      narration: x',
        '      steps:',
        '        - kind: http',
        '          label: Oversized',
        '          method: POST',
        '          url: https://a.example.test/post',
        '          bodyBytes: 2048',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    const expression = md.match(/-d "(\$\(.*\))"/)[1];
    const { stdout } = execaSync('bash', ['-c', `printf %s "${expression}" | wc -c`]);
    expect(Number(stdout.trim())).toBe(2048);
  });

  test('a portForward step tells the reader to start the forward before its curl, and a logs step renders the same kubectl logs command the engine runs', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-observability-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: one',
        '      title: One',
        '      narration: x',
        '      steps:',
        '        - kind: http',
        '          label: Envoy stats',
        '          url: http://127.0.0.1:19000/stats/prometheus',
        '          portForward: { deployment: gw, port: 19000 }',
        '        - kind: logs',
        '          label: Retries',
        '          deployment: backend',
        '          since: 30s',
        '          match: "uri=\\"/status/503\\" it\'s"',
        '          expectMinMatches: 4',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    const forward = 'kubectl port-forward deployment/gw -n kgateway-system 19000:19000';
    expect(md.indexOf(forward)).toBeGreaterThan(-1);
    expect(md.indexOf(forward)).toBeLessThan(
      md.indexOf('curl -X GET "http://127.0.0.1:19000/stats/prometheus"'),
    );
    expect(md).toContain(
      `kubectl logs deployment/backend -n kgateway-system --since=30s | grep -F 'uri="/status/503" it'\\''s'`,
    );
    expect(md).toContain('Expected: at least 4 matching lines.');
  });

  test('clientCertSecret steps save the cert and key from the Secret once per screen, then pass them to --cert/--key', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-client-cert-secret-'));
    const step = label => [
      '        - kind: http',
      `          label: ${label}`,
      '          url: https://a.example.test/get',
      '          clientCertSecret: { name: tenant-a-client, namespace: tour }',
    ];
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: one',
        '      title: One',
        '      narration: x',
        '      steps:',
        ...step('First'),
        ...step('Second'),
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    const saveCert =
      "kubectl get secret tenant-a-client -n tour -o jsonpath='{.data.tls\\.crt}' | base64 -d > tenant-a-client.crt";
    const saveKey =
      "kubectl get secret tenant-a-client -n tour -o jsonpath='{.data.tls\\.key}' | base64 -d > tenant-a-client.key";
    expect(md.split(saveCert)).toHaveLength(2);
    expect(md.split(saveKey)).toHaveLength(2);
    expect(md.indexOf(saveKey)).toBeLessThan(md.indexOf('**First**'));
    expect(md.split('--cert tenant-a-client.crt --key tenant-a-client.key')).toHaveLength(3);
  });

  test('resolveGateway steps render a LoadBalancer lookup once per Gateway per screen, then --resolve against ${LB_IP}', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-resolve-gateway-'));
    const step = (label, url, gateway) => [
      '        - kind: http',
      `          label: ${label}`,
      `          url: ${url}`,
      `          resolveGateway: { name: ${gateway} }`,
    ];
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: one',
        '      title: One',
        '      narration: x',
        '      steps:',
        ...step('A1', 'https://a.example.test/get', 'gw-a'),
        ...step('A2', 'https://a.example.test:8443/get', 'gw-a'),
        ...step('B1', 'http://b.example.test/get', 'gw-b'),
        ...step('A3', 'https://a.example.test/get', 'gw-a'),
        '    - name: two',
        '      title: Two',
        '      narration: x',
        '      steps:',
        ...step('A4', 'https://a.example.test/get', 'gw-a'),
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    const lookupA =
      "export LB_IP=$(kubectl get svc gw-a -n kgateway-system -o jsonpath='{.status.loadBalancer.ingress[0].ip}{.status.loadBalancer.ingress[0].hostname}')";
    const lookupB = lookupA.replace('gw-a', 'gw-b');
    const order = [
      lookupA,
      '**A1**',
      '**A2**',
      lookupB,
      '**B1**',
      lookupA,
      '**A3**',
      '## Two',
      lookupA,
      '**A4**',
    ];
    let at = -1;
    for (const marker of order) {
      const next = md.indexOf(marker, at + 1);
      expect({ marker, found: next > at }).toEqual({ marker, found: true });
      at = next;
    }
    expect(md.split(lookupA)).toHaveLength(4);
    expect(md).toContain('--resolve "a.example.test:443:${LB_IP}"');
    expect(md).toContain('--resolve "a.example.test:8443:${LB_IP}"');
    expect(md).toContain('--resolve "b.example.test:80:${LB_IP}"');
  });

  test('an expectConnectionFailure step with no connectionFailureReason defaults to "nothing is listening anymore" (e.g. a removed listener)', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-connfail-default-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: http',
        '          label: Plain HTTP (dropped listener)',
        '          method: GET',
        '          url: http://example.test/get',
        '          expectConnectionFailure: true',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain(
      'Expected outcome: the connection fails outright (nothing is listening anymore).',
    );
  });

  test('an expectConnectionFailure step with connectionFailureReason renders that reason instead of the default (e.g. an active TLS handshake rejection)', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-connfail-reason-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: http',
        '          label: No client cert',
        '          method: GET',
        '          url: https://007-mtls.tour.kgw-poc.test/get',
        '          expectConnectionFailure: true',
        "          connectionFailureReason: 'the TLS handshake is rejected - no client certificate presented, and this Gateway requires one'",
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain(
      'Expected outcome: the connection fails outright (the TLS handshake is rejected - no client certificate presented, and this Gateway requires one).',
    );
    expect(md).not.toContain('nothing is listening anymore');
  });

  test('a traffic-split step with tallyBy: $status renders a runnable bash loop tallying by HTTP status', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-traffic-status-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: traffic-split',
        '          label: Burst',
        '          url: https://example.test/v1/meta',
        '          requestCount: 5',
        '          tallyBy: "$status"',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('```bash');
    expect(md).toContain('for i in $(seq 1 5)');
    expect(md).toContain("curl -s -o /dev/null -w '%{http_code}\\n'");
    expect(md).toContain('https://example.test/v1/meta');
    expect(md).not.toContain('jq -r');
    expect(md).not.toContain('declare -A');

    // Run it under macOS's stock bash 3.2 with a curl that answers 200, 200, 200, then 429s.
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'curl'),
      `#!/bin/sh\nn=$(cat "${root}/count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${root}/count"\nif [ $n -le 3 ]; then echo 200; else echo 429; fi\n`,
    );
    chmodSync(join(bin, 'curl'), 0o755);
    const script = md.match(/```bash\n([\s\S]*?)\n```/)[1];
    const { stdout } = execaSync('/bin/bash', ['-c', script], {
      env: { PATH: `${bin}:${process.env.PATH}` },
    });
    expect(stdout.split('\n').map(line => line.trim())).toEqual(['3 200', '2 429']);
  });

  test('a traffic-split step with resolve renders a --resolve flag, the same way an http step does', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-traffic-resolve-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: traffic-split',
        '          label: Burst',
        '          url: https://tour.kgw-poc.test/get',
        "          resolve: 'tour.kgw-poc.test:443:<LB-IP>'",
        '          requestCount: 15',
        '          tallyBy: "$status"',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('--resolve "tour.kgw-poc.test:443:<LB-IP>"');
  });

  test('a traffic-split step with insecure renders a -k flag, the same way an http step does', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-traffic-insecure-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: traffic-split',
        '          label: Burst',
        '          url: https://tour.kgw-poc.test/get',
        "          resolve: 'tour.kgw-poc.test:443:<LB-IP>'",
        '          insecure: true',
        '          requestCount: 15',
        '          tallyBy: "$status"',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('-k');
  });

  test('a traffic-split step tallying by a JSON field renders a runnable bash loop using jq extraction, with header/credential support shared with http steps', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-traffic-field-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: traffic-split',
        '          label: Burst',
        '          url: https://example.test/v1/meta',
        '          requestCount: 20',
        '          tallyBy: color',
        "          headers: { x-api-key: '{{vars.apiKey}}' }",
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('```bash');
    expect(md).toContain('for i in $(seq 1 20)');
    expect(md).toContain('jq -r \'.color // "unknown"\'');
    expect(md).toContain('-H "x-api-key: ${API_KEY}"');
    expect(md).not.toContain('{{vars.apiKey}}');
  });

  test('traffic-split, prompt, and promote steps render as prose/commands, not raw step objects', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-steps-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: traffic-split',
        '          label: Burst',
        '          url: https://example.test/v1/meta',
        '          requestCount: 20',
        '          tallyBy: color',
        '        - kind: prompt',
        '          label: API key',
        '          variableName: apiKey',
        '        - kind: promote',
        '          label: Promote',
        '          rollout: skygate-canary',
        '          namespace: kgateway-system',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('20 requests');
    expect(md).toContain("printf '%s: ' 'API key'; read -r API_KEY; echo; export API_KEY");
    expect(md).toContain('later steps read it from `${API_KEY}`');
    expect(md).not.toContain('{{vars.');
    expect(md).toContain('kubectl patch rollout skygate-canary');
  });

  test('git-push and wait-for-sync steps render the git and ArgoCD commands the engine runs', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-gitops-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: git-push',
        '          label: Ship v2',
        '          repoUrl: https://github.com/org/repo',
        '          branch: main',
        '          filePath: usecases/demo/rollout.yaml',
        '          fieldPath: spec.template.spec.containers.0.env.3.value',
        '          value: green',
        '          commitMessage: "ship v2 (it\'s green)"',
        '        - kind: wait-for-sync',
        '          label: Sync',
        '          application: demo',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).not.toContain('not reproducible');
    expect(md).toContain('"https://x-access-token:${GITHUB_TOKEN}@github.com/org/repo.git"');
    expect(md).toContain(
      `yq -i '.spec.template.spec.containers[0].env[3].value = "green"' "\${KGW_FK_GITOPS_DIR}/usecases/demo/rollout.yaml"`,
    );
    expect(md).toContain("commit -m 'ship v2 (it'\\''s green)'");
    expect(md).toContain('git -C "${KGW_FK_GITOPS_DIR}" push origin HEAD');
    expect(md).toContain('kubectl annotate application.argoproj.io/demo -n argocd');
    expect(md).toContain("--for=jsonpath='{.status.sync.status}'=Synced");
    for (const [, block] of md.matchAll(/```bash\n([\s\S]*?)```/g)) {
      expect(execaSync('bash', ['-n'], { input: block, reject: false }).exitCode).toBe(0);
    }
  });

  test('a git-push step renders a repo URL written as a shell variable the same way', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-gitops-var-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: git-push',
        '          label: Ship',
        "          repoUrl: '${GITOPS_REPOURL}'",
        '          branch: main',
        '          filePath: a.yaml',
        '          fieldPath: a.b',
        '          value: 3',
        '          commitMessage: m',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('"https://x-access-token:${GITHUB_TOKEN}@${GITOPS_REPOURL#https://}.git"');
    expect(md).toContain("yq -i '.a.b = 3'");
  });

  test('a walkthrough using {{env.*}} templates against its own spec.environment is genericized, never leaking the real domain', async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-genericize-'));
    const envDir = join(root, 'config', 'environments');
    mkdirSync(envDir, { recursive: true });
    writeFileSync(
      join(envDir, 'local.yaml'),
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Environment',
        'metadata:',
        '  name: local',
        'spec:',
        '  domains: { app: { skygate: skygate.example.com } }',
        '',
      ].join('\n'),
    );
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  environment: local',
        '  screens:',
        '    - name: screen-one',
        '      title: Screen One',
        '      narration: x',
        '      steps:',
        '        - kind: http',
        '          label: GET /v1/flights',
        '          method: GET',
        "          url: 'https://{{env.domains.app.skygate}}/v1/flights'",
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');
    EnvironmentManager.ENVIRONMENTS_DIR = envDir;

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('${DOMAINS_APP_SKYGATE}');
    expect(md).not.toContain('skygate.example.com');
  });

  test("renders a screen's heading and narration before its teardown/setup content", async () => {
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-heading-order-'));
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: screen-one',
        '      title: Important Screen',
        '      narration: This is what we are doing.',
        '      teardown:',
        '        - name: fake-route',
        '          config: { instanceName: prior }',
        '      setup:',
        '        - name: fake-route',
        '          config: { instanceName: next }',
        '      steps: []',
        '',
      ].join('\n'),
    );
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');

    const md = await WalkthroughAdapter.generate('demo', 0, root);
    const headingAt = md.indexOf('## Important Screen');
    const teardownAt = md.indexOf('kubectl delete ConfigMap prior');
    const setupAt = md.indexOf('kind: ConfigMap');
    expect(headingAt).toBeGreaterThanOrEqual(0);
    expect(teardownAt).toBeGreaterThanOrEqual(0);
    expect(setupAt).toBeGreaterThanOrEqual(0);
    expect(headingAt).toBeLessThan(teardownAt);
    expect(headingAt).toBeLessThan(setupAt);
  });
});

/** Declares its cleanup as a target list that differs from what its dry-run renders. */
class TargetedFeature extends Feature {
  async deploy() {
    await this.applyResource({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: 'rendered-only' },
    });
  }

  cleanupTargets() {
    return [
      { kind: 'Secret', name: `${this.config.instanceName}-secret`, namespace: this.namespace },
    ];
  }

  async cleanup() {
    await this.deleteCleanupTargets();
  }
}

describe('WalkthroughAdapter teardown and cleanup', () => {
  let origDir, root;
  beforeEach(() => {
    origDir = WalkthroughManager.WALKTHROUGHS_DIR;
    FeatureManager.register('targeted', TargetedFeature);
    root = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-adapter-teardown-'));
    WalkthroughManager.WALKTHROUGHS_DIR = join(root, 'config', 'walkthroughs');
  });
  afterEach(() => {
    WalkthroughManager.WALKTHROUGHS_DIR = origDir;
    rmSync(root, { recursive: true, force: true });
  });

  const screen = (name, { teardown = [], setup = [] }) => [
    `    - name: ${name}`,
    `      title: ${name} Title`,
    '      narration: x',
    ...(teardown.length ? ['      teardown:', ...teardown.map(ref => `        - ${ref}`)] : []),
    ...(setup.length ? ['      setup:', ...setup.map(ref => `        - ${ref}`)] : []),
    '      steps: []',
  ];

  function write(preProvision, screens) {
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  preProvision:',
        ...preProvision.map(ref => `    - ${ref}`),
        '  screens:',
        ...screens.flat(),
        '',
      ].join('\n'),
    );
  }

  test('a teardown renders real delete commands, introduced by the screen that applied it - even several screens back', async () => {
    write(
      [],
      [
        screen('one', { setup: ['{ name: fake-route, config: { instanceName: a } }'] }),
        screen('two', { setup: ['{ name: fake-route, config: { instanceName: b } }'] }),
        screen('three', { teardown: ['{ name: fake-route, config: { instanceName: a } }'] }),
      ],
    );
    const md = await WalkthroughAdapter.generate('demo', 0, root);
    const three = md.slice(md.indexOf('## three Title'));
    expect(three).toContain(
      'First remove what *one Title* applied:\n\n```bash\nkubectl delete ConfigMap a --ignore-not-found=true\n```',
    );
    expect(md).not.toContain('Removes `');
  });

  test("a teardown uses the feature's own cleanupTargets() over its dry-run resources", async () => {
    write(
      [],
      [
        screen('one', { setup: ['{ name: targeted, config: { instanceName: t } }'] }),
        screen('two', { teardown: ['{ name: targeted, config: { instanceName: t } }'] }),
      ],
    );
    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain(
      'kubectl delete Secret t-secret -n kgateway-system --ignore-not-found=true',
    );
    expect(md).not.toContain('kubectl delete ConfigMap rendered-only');
  });

  test("a teardown uses a feature sidecar's own cleanup() when it has one", async () => {
    const sidecarDir = join(root, 'features', 'fake-route');
    mkdirSync(sidecarDir, { recursive: true });
    writeFileSync(
      join(sidecarDir, 'runbook.js'),
      "export const generate = () => 'sidecar setup';\nexport const cleanup = cfg => `sidecar removes ${cfg.instanceName}\\n`;\n",
    );
    write(
      [],
      [
        screen('one', { setup: ['{ name: fake-route, config: { instanceName: s } }'] }),
        screen('two', { teardown: ['{ name: fake-route, config: { instanceName: s } }'] }),
      ],
    );
    const md = await WalkthroughAdapter.generate('demo', 0, root);
    expect(md).toContain('First remove what *one Title* applied:\n\nsidecar removes s');
  });

  test('cleanup() removes exactly what a complete run leaves applied, latest first, each re-applied instance once', async () => {
    write(
      ['{ name: fake-route, config: { instanceName: backend } }'],
      [
        screen('one', {
          setup: [
            '{ name: fake-route, config: { instanceName: route } }',
            '{ name: fake-route, config: { instanceName: gone } }',
          ],
        }),
        screen('two', {
          teardown: ['{ name: fake-route, config: { instanceName: gone } }'],
          setup: ['{ name: targeted, config: { instanceName: t } }'],
        }),
        screen('three', { setup: ['{ name: fake-route, config: { instanceName: route } }'] }),
      ],
    );
    const md = await WalkthroughAdapter.cleanup('demo', root);
    const deletes = md.match(/^kubectl delete .*$/gm);
    expect(deletes).toEqual([
      'kubectl delete ConfigMap route --ignore-not-found=true',
      'kubectl delete Secret t-secret -n kgateway-system --ignore-not-found=true',
      'kubectl delete ConfigMap backend --ignore-not-found=true',
    ]);
  });

  test('cleanup() deletes a resource two different features share only once', async () => {
    FeatureManager.register('targeted-twin', TargetedFeature);
    write(
      [],
      [
        screen('one', { setup: ['{ name: targeted, config: { instanceName: shared } }'] }),
        screen('two', {
          setup: [
            '{ name: targeted-twin, config: { instanceName: shared } }',
            '{ name: fake-route, config: { instanceName: x } }',
          ],
        }),
      ],
    );
    const md = await WalkthroughAdapter.cleanup('demo', root);
    expect(md.split('kubectl delete Secret shared-secret')).toHaveLength(2);
    expect(md).toContain('kubectl delete ConfigMap x');
    expect(md).not.toContain('```bash\n```');
  });

  test('cleanup() is empty when every applied instance is torn down by a later screen', async () => {
    write(
      [],
      [
        screen('one', { setup: ['{ name: fake-route, config: { instanceName: a } }'] }),
        screen('two', { teardown: ['{ name: fake-route, config: { instanceName: a } }'] }),
      ],
    );
    expect(await WalkthroughAdapter.cleanup('demo', root)).toBe('');
  });

  test('envVarsFor lists the GitOps variables when a step pushes to the GitOps repo', async () => {
    writeWalkthrough(
      root,
      [
        'apiVersion: kgateway.demo/v1',
        'kind: Walkthrough',
        'metadata:',
        '  name: demo',
        'spec:',
        '  screens:',
        '    - name: ship',
        '      title: Ship',
        '      narration: x',
        '      steps:',
        '        - kind: git-push',
        '          label: Ship v2',
        '          repoUrl: https://example.com/org/repo',
        '          branch: main',
        '          filePath: a.yaml',
        '          fieldPath: a.b',
        '          value: x',
        '          commitMessage: m',
        '',
      ].join('\n'),
    );
    const vars = await WalkthroughAdapter.envVarsFor('demo', root);
    expect(vars.find(v => v.name === 'GITHUB_TOKEN')?.required).toBe(true);
    expect(vars.map(v => v.name)).toContain('KGW_FK_GITOPS_DIR');
  });
});
