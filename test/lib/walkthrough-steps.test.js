import { test, expect, describe, beforeEach, afterEach, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer } from 'node:https';
import { execaSync } from 'execa';
import {
  runStep,
  runHttpStep,
  runTrafficSplitStep,
  buildHttpRequest,
  executeHttpRequest,
  resolveVariables,
  runLogsStep,
  assertTlsOptionsSupported,
} from '../../src/lib/walkthrough-steps.js';
import { KubernetesHelper } from '../../src/lib/common.js';

describe('runHttpStep', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('fires a GET with no Authorization header when credential is absent', async () => {
    let seenRequest;
    globalThis.fetch = async (url, options) => {
      seenRequest = { url, options };
      return new Response('ok', { status: 200 });
    };

    const result = await runHttpStep(
      { method: 'GET', url: 'http://example.com/v1/flights', expectStatus: 200 },
      {
        credentials: {
          getToken: async () => {
            throw new Error('should not be called');
          },
        },
      },
    );

    expect(seenRequest.url).toBe('http://example.com/v1/flights');
    expect(seenRequest.options.headers.Authorization).toBeUndefined();
    expect(result).toEqual({
      kind: 'http',
      request: { method: 'GET', url: 'http://example.com/v1/flights', headers: {} },
      status: 200,
      expectStatus: 200,
      expectResponseHeader: undefined,
      passed: true,
      body: 'ok',
      headers: {},
    });
  });

  test("captures response headers into the result, keyed lowercase (fetch's own normalization)", async () => {
    globalThis.fetch = async () =>
      new Response('{}', { status: 200, headers: { 'X-Transformed-By': 'kgateway' } });
    const result = await runHttpStep(
      { method: 'GET', url: 'http://example.com' },
      { credentials: {} },
    );
    expect(result.headers['x-transformed-by']).toBe('kgateway');
  });

  test('passed is true when the response header matches expectResponseHeader', async () => {
    globalThis.fetch = async () =>
      new Response('{}', { status: 200, headers: { 'X-Transformed-By': 'kgateway' } });
    const result = await runHttpStep(
      {
        method: 'GET',
        url: 'http://example.com',
        expectStatus: 200,
        expectResponseHeader: { name: 'X-Transformed-By', value: 'kgateway' },
      },
      { credentials: {} },
    );
    expect(result.passed).toBe(true);
  });

  test('passed is false when the response header does not match expectResponseHeader, even if status matches', async () => {
    globalThis.fetch = async () => new Response('{}', { status: 200 });
    const result = await runHttpStep(
      {
        method: 'GET',
        url: 'http://example.com',
        expectStatus: 200,
        expectResponseHeader: { name: 'X-Transformed-By', value: 'kgateway' },
      },
      { credentials: {} },
    );
    expect(result.passed).toBe(false);
  });

  test('resolves a credential into a Bearer Authorization header', async () => {
    let seenHeaders;
    globalThis.fetch = async (_url, options) => {
      seenHeaders = options.headers;
      return new Response('{}', { status: 200 });
    };

    await runHttpStep(
      { method: 'GET', url: 'http://example.com/v1/flights', credential: 'demo-viewer' },
      { credentials: { getToken: async name => `token-for-${name}` } },
    );

    expect(seenHeaders.Authorization).toBe('Bearer token-for-demo-viewer');
  });

  test('passed is false when status does not match expectStatus', async () => {
    globalThis.fetch = async () => new Response('denied', { status: 401 });
    const result = await runHttpStep(
      { method: 'GET', url: 'http://example.com/v1/flights', expectStatus: 200 },
      { credentials: {} },
    );
    expect(result.passed).toBe(false);
    expect(result.status).toBe(401);
  });

  test('passed is true when expectStatus is omitted, regardless of status', async () => {
    globalThis.fetch = async () => new Response('', { status: 500 });
    const result = await runHttpStep(
      { method: 'GET', url: 'http://example.com' },
      { credentials: {} },
    );
    expect(result.passed).toBe(true);
  });

  test('a connection failure throws when expectConnectionFailure is not set', async () => {
    globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };

    await expect(
      runHttpStep({ method: 'GET', url: 'http://example.com' }, { credentials: {} }),
    ).rejects.toThrow('fetch failed');
  });

  test('a connection failure is a passing result when expectConnectionFailure is set', async () => {
    globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };

    const result = await runHttpStep(
      { method: 'GET', url: 'http://example.com', expectConnectionFailure: true },
      { credentials: {} },
    );

    expect(result).toEqual({
      kind: 'http',
      request: { method: 'GET', url: 'http://example.com', headers: {} },
      status: null,
      expectStatus: undefined,
      expectResponseHeader: undefined,
      passed: true,
      body: 'fetch failed',
    });
  });

  test('is a failing result when expectConnectionFailure is set but the request still connects', async () => {
    globalThis.fetch = async () => new Response('ok', { status: 200 });

    const result = await runHttpStep(
      { method: 'GET', url: 'http://example.com', expectConnectionFailure: true },
      { credentials: {} },
    );

    expect(result.passed).toBe(false);
    expect(result.status).toBe(200);
  });
});

describe('assertTlsOptionsSupported', () => {
  test('passes under Bun', () => {
    expect(() => assertTlsOptionsSupported({ label: 'mTLS' }, { bun: '1.3.14' })).not.toThrow();
  });

  test("throws under Node, whose fetch would silently ignore the step's TLS options", () => {
    expect(() => assertTlsOptionsSupported({ label: 'mTLS' }, { node: '24.14.0' })).toThrow(
      /Step 'mTLS' needs TLS options only Bun's fetch supports/,
    );
  });
});

describe('buildHttpRequest bodyBytes', () => {
  test('builds a body of exactly bodyBytes bytes', async () => {
    const request = await buildHttpRequest(
      { label: 'big', method: 'POST', url: 'https://a.example.test/post', bodyBytes: 2048 },
      {},
    );
    expect(Buffer.byteLength(request.body)).toBe(2048);
  });

  test('throws when both body and bodyBytes are set', async () => {
    await expect(
      buildHttpRequest(
        { label: 'big', url: 'https://a.example.test/', body: 'x', bodyBytes: 1 },
        {},
      ),
    ).rejects.toThrow(/both body and bodyBytes/);
  });
});

describe('runLogsStep', () => {
  let originalKubectl, calls;
  beforeEach(() => {
    originalKubectl = KubernetesHelper.kubectl;
    calls = [];
    KubernetesHelper.kubectl = async args => {
      calls.push(args);
      return { exitCode: 0, stdout: 'uri="/status/503"\nuri="/get"\nuri="/status/503"\n' };
    };
  });
  afterEach(() => {
    KubernetesHelper.kubectl = originalKubectl;
  });

  test('reads the deployment logs with the configured window', async () => {
    await runStep({ kind: 'logs', deployment: 'backend', since: '30s', tail: 50 }, {});
    expect(calls).toEqual([
      ['logs', 'deployment/backend', '-n', 'kgateway-system', '--tail=50', '--since=30s'],
    ]);
  });

  test('passes only when at least expectMinMatches lines contain match', async () => {
    const enough = await runLogsStep({
      deployment: 'backend',
      match: '/status/503',
      expectMinMatches: 2,
    });
    expect(enough).toEqual({
      kind: 'logs',
      lines: ['uri="/status/503"', 'uri="/status/503"'],
      matchCount: 2,
      expectMinMatches: 2,
      passed: true,
    });

    const tooFew = await runLogsStep({
      deployment: 'backend',
      match: '/status/503',
      expectMinMatches: 4,
    });
    expect(tooFew.passed).toBe(false);
  });

  test('without match, returns every line and always passes', async () => {
    const result = await runLogsStep({ deployment: 'backend' });
    expect(result.lines).toHaveLength(3);
    expect(result.passed).toBe(true);
  });
});

describe('runHttpStep portForward', () => {
  let originalFetch, originalPortForward, events;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalPortForward = KubernetesHelper.portForward;
    events = [];
    KubernetesHelper.portForward = async (namespace, target, port) => {
      events.push(`open ${namespace} ${target} ${port}`);
      return { close: () => events.push('close') };
    };
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    KubernetesHelper.portForward = originalPortForward;
  });

  const step = {
    label: 'Envoy stats',
    url: 'http://127.0.0.1:19000/stats/prometheus',
    portForward: { deployment: 'gw', port: 19000 },
  };

  test('opens the forward before the request and closes it after', async () => {
    globalThis.fetch = async url => {
      events.push(`fetch ${url}`);
      return new Response('ok', { status: 200 });
    };
    const result = await runHttpStep(step, {});
    expect(result.status).toBe(200);
    expect(events).toEqual([
      'open kgateway-system deployment/gw 19000',
      'fetch http://127.0.0.1:19000/stats/prometheus',
      'close',
    ]);
  });

  test('closes the forward even when the request fails', async () => {
    globalThis.fetch = async () => {
      throw new Error('boom');
    };
    await expect(runHttpStep(step, {})).rejects.toThrow('boom');
    expect(events.at(-1)).toBe('close');
  });

  test('throws when the URL does not target the forwarded local port', async () => {
    await expect(
      runHttpStep({ ...step, url: 'http://127.0.0.1:9092/metrics' }, {}),
    ).rejects.toThrow(/forwards port 19000/);
    expect(events).toEqual([]);
  });
});

describe('KubernetesHelper.portForward', () => {
  let dir, originalPath;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kgw-port-forward-'));
    originalPath = process.env.PATH;
    process.env.PATH = `${dir}:${originalPath}`;
  });
  afterEach(() => {
    process.env.PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  function fakeKubectl(script) {
    writeFileSync(join(dir, 'kubectl'), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, 'kubectl'), 0o755);
  }

  test('resolves once kubectl reports it is forwarding, and close() stops it', async () => {
    fakeKubectl('echo "Forwarding from 127.0.0.1:19000 -> 19000"; sleep 30');
    const forward = await KubernetesHelper.portForward('ns', 'deployment/gw', 19000, 5);
    forward.close();
  });

  test("rejects with kubectl's own error when it exits before forwarding", async () => {
    fakeKubectl('echo "error: deployments.apps \\"gw\\" not found" >&2; exit 1');
    await expect(KubernetesHelper.portForward('ns', 'deployment/gw', 19000, 5)).rejects.toThrow(
      /not found/,
    );
  });
});

describe('runHttpStep address override', () => {
  let originalFetch, originalGetLoadBalancerAddress, seenRequests;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalGetLoadBalancerAddress = KubernetesHelper.getLoadBalancerAddress;
    seenRequests = [];
    globalThis.fetch = async (url, options) => {
      seenRequests.push({ url, options });
      return new Response('ok', { status: 200 });
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    KubernetesHelper.getLoadBalancerAddress = originalGetLoadBalancerAddress;
  });

  test('throws, never sends, on a placeholder address - URL.hostname would otherwise silently keep the real host', async () => {
    const step = {
      label: 'GET',
      url: 'https://tour.example.test/get',
      resolve: 'tour.example.test:443:<LB-IP>',
    };
    await expect(runHttpStep(step, {})).rejects.toThrow(/'<LB-IP>'.*not an IP address or hostname/);
    expect(seenRequests).toEqual([]);
  });

  test('an expectConnectionFailure step with an unresolvable override throws instead of passing for the wrong reason', async () => {
    globalThis.fetch = async () => {
      throw new Error('Unable to connect. Is the computer able to access the url?');
    };
    const step = {
      label: 'No client cert',
      url: 'https://007-mtls.tour.example.test/get',
      resolve: '007-mtls.tour.example.test:443:<LB-IP>',
      insecure: true,
      expectConnectionFailure: true,
    };
    await expect(runHttpStep(step, {})).rejects.toThrow(/not an IP address or hostname/);
  });

  test('throws when resolve names a different host than the URL', async () => {
    const step = {
      label: 'GET',
      url: 'https://a.example.test/get',
      resolve: 'b.example.test:443:10.0.0.5',
    };
    await expect(runHttpStep(step, {})).rejects.toThrow(/does not match/);
  });

  test('throws when resolve is not host:port:address', async () => {
    await expect(
      runHttpStep({ label: 'GET', url: 'https://a.example.test/', resolve: '10.0.0.5' }, {}),
    ).rejects.toThrow(/host:port:address/);
  });

  test("resolveGateway connects to the Gateway Service's live LoadBalancer address, keeping Host and SNI", async () => {
    const lookups = [];
    KubernetesHelper.getLoadBalancerAddress = async (namespace, name) => {
      lookups.push({ namespace, name });
      return '172.18.0.7';
    };
    const step = {
      label: 'GET',
      url: 'https://tour.example.test/get',
      resolveGateway: { name: 'tour-gateway' },
    };

    const result = await runHttpStep(step, {});

    expect(result.status).toBe(200);
    expect(lookups).toEqual([{ namespace: 'kgateway-system', name: 'tour-gateway' }]);
    expect(seenRequests[0].url).toBe('https://172.18.0.7/get');
    expect(seenRequests[0].options.headers.Host).toBe('tour.example.test');
    expect(seenRequests[0].options.tls.serverName).toBe('tour.example.test');
  });

  test('resolveGateway accepts a LoadBalancer hostname too, and an explicit namespace', async () => {
    KubernetesHelper.getLoadBalancerAddress = async namespace => `lb-${namespace}.elb.example.com`;
    await runHttpStep(
      {
        label: 'GET',
        url: 'https://tour.example.test/get',
        resolveGateway: { name: 'gw', namespace: 'tour' },
      },
      {},
    );
    expect(seenRequests[0].url).toBe('https://lb-tour.elb.example.com/get');
  });

  test('throws when a step sets both resolve and resolveGateway', async () => {
    const step = {
      label: 'GET',
      url: 'https://a.example.test/',
      resolve: 'a.example.test:443:10.0.0.5',
      resolveGateway: { name: 'gw' },
    };
    await expect(runHttpStep(step, {})).rejects.toThrow(/both resolve and resolveGateway/);
  });

  test('throws when only one of clientCertRef/clientKeyRef is set, rather than sending a half-configured client cert', async () => {
    await expect(
      runHttpStep(
        { label: 'mTLS', url: 'https://a.example.test/', clientCertRef: 'client.crt' },
        {},
      ),
    ).rejects.toThrow(/both clientCertRef and clientKeyRef/);
    expect(seenRequests).toEqual([]);
  });
});

describe('runHttpStep against a real TLS server (resolve/insecure/client-cert/body)', () => {
  let tmpDir,
    serverKeyPath,
    serverCertPath,
    clientKeyPath,
    clientCertPath,
    server,
    port,
    receivedRequests;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'kgw-walkthrough-steps-tls-'));
    serverKeyPath = join(tmpDir, 'server-key.pem');
    serverCertPath = join(tmpDir, 'server-cert.pem');
    clientKeyPath = join(tmpDir, 'client-key.pem');
    clientCertPath = join(tmpDir, 'client-cert.pem');

    // Self-signed certs (own issuer == own subject) - the server trusts the client cert
    // directly as its CA, so no separate CA keypair is needed for this test.
    execaSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      serverKeyPath,
      '-out',
      serverCertPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=tour.invalid.test',
    ]);
    execaSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      clientKeyPath,
      '-out',
      clientCertPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=test-client',
    ]);
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    receivedRequests = [];
    server = createServer(
      {
        key: readFileSync(serverKeyPath),
        cert: readFileSync(serverCertPath),
        ca: readFileSync(clientCertPath),
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        let body = '';
        req.on('data', chunk => (body += chunk));
        req.on('end', () => {
          receivedRequests.push({ host: req.headers.host, body });
          res.end('ok');
        });
      },
    );
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  afterEach(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  test('sends the client cert/key, honors insecure, rewrites the connection via resolve, and sends the body', async () => {
    // tour.invalid.test (RFC 2606 .test TLD) never resolves over real DNS - a passing
    // result here is only possible because `resolve` redirected the connection to the
    // loopback server, never because the hostname happened to work.
    const step = {
      method: 'POST',
      url: `https://tour.invalid.test:${port}/post`,
      resolve: `tour.invalid.test:${port}:127.0.0.1`,
      insecure: true,
      clientCertRef: clientCertPath,
      clientKeyRef: clientKeyPath,
      body: '{"hello":"world"}',
    };

    const result = await runHttpStep(step, { credentials: {} });

    expect(result.status).toBe(200);
    expect(receivedRequests).toEqual([
      { host: `tour.invalid.test:${port}`, body: '{"hello":"world"}' },
    ]);
  });

  test('clientCertSecret presents the cert/key read live from the cluster Secret', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    const reads = [];
    KubernetesHelper.kubectl = async args => {
      reads.push(args.slice(0, 5));
      const data = {
        'tls.crt': readFileSync(clientCertPath).toString('base64'),
        'tls.key': readFileSync(clientKeyPath).toString('base64'),
      };
      return { exitCode: 0, stdout: JSON.stringify({ data }) };
    };
    try {
      const step = {
        label: 'mTLS',
        url: `https://tour.invalid.test:${port}/get`,
        resolve: `tour.invalid.test:${port}:127.0.0.1`,
        insecure: true,
        clientCertSecret: { name: 'tour-client', namespace: 'tour' },
      };
      const result = await runHttpStep(step, {});
      expect(result.status).toBe(200);
      expect(reads).toEqual([['get', 'secret', 'tour-client', '-n', 'tour']]);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });

  test('a missing clientCertSecret throws even on an expectConnectionFailure step, instead of passing as a rejected handshake', async () => {
    const originalKubectl = KubernetesHelper.kubectl;
    KubernetesHelper.kubectl = async () => ({ exitCode: 1, stdout: '' });
    try {
      const step = {
        label: 'Wrong tenant',
        url: `https://tour.invalid.test:${port}/get`,
        resolve: `tour.invalid.test:${port}:127.0.0.1`,
        insecure: true,
        clientCertSecret: { name: 'missing' },
        expectConnectionFailure: true,
      };
      await expect(runHttpStep(step, {})).rejects.toThrow(/'kgateway-system\/missing' not found/);
      expect(receivedRequests).toEqual([]);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});

describe('buildHttpRequest', () => {
  test('resolves a credential into a Bearer header without firing any request', async () => {
    let fetchCalled = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return new Response('ok', { status: 200 });
    };

    try {
      const request = await buildHttpRequest(
        { method: 'GET', url: 'http://example.com/v1/flights', credential: 'demo-viewer' },
        { credentials: { getToken: async name => `token-for-${name}` } },
      );

      expect(request).toEqual({
        method: 'GET',
        url: 'http://example.com/v1/flights',
        headers: { Authorization: 'Bearer token-for-demo-viewer' },
      });
      expect(fetchCalled).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('executeHttpRequest', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('fires an already-built request and returns the full result', async () => {
    globalThis.fetch = async () => new Response('ok', { status: 200 });
    const request = { method: 'GET', url: 'http://example.com', headers: {} };

    const result = await executeHttpRequest({ expectStatus: 200 }, request);

    expect(result).toEqual({
      kind: 'http',
      request,
      status: 200,
      expectStatus: 200,
      expectResponseHeader: undefined,
      passed: true,
      body: 'ok',
      headers: {},
    });
  });

  test('a connection failure is a passing result when expectConnectionFailure is set', async () => {
    globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };
    const request = { method: 'GET', url: 'http://example.com', headers: {} };

    const result = await executeHttpRequest({ expectConnectionFailure: true }, request);

    expect(result).toEqual({
      kind: 'http',
      request,
      status: null,
      expectStatus: undefined,
      expectResponseHeader: undefined,
      passed: true,
      body: 'fetch failed',
    });
  });
});

describe('runTrafficSplitStep', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('tallies responses by the configured field', async () => {
    const colors = ['blue', 'blue', 'green', 'blue'];
    let i = 0;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ color: colors[i++] }), { status: 200 });

    const result = await runTrafficSplitStep({
      url: 'http://example.com/v1/meta',
      requestCount: 4,
      tallyBy: 'color',
    });

    expect(result).toEqual({
      kind: 'traffic-split',
      request: { method: 'GET', url: 'http://example.com/v1/meta', headers: {} },
      tally: { blue: 3, green: 1 },
      requestCount: 4,
    });
  });
});

describe('runStep', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('dispatches to the right executor by kind', async () => {
    globalThis.fetch = async () => new Response('ok', { status: 200 });
    const result = await runStep(
      { kind: 'http', method: 'GET', url: 'http://example.com' },
      { credentials: {} },
    );
    expect(result.kind).toBe('http');
  });

  test('throws for an unknown kind', async () => {
    await expect(runStep({ kind: 'unknown' }, { credentials: {} })).rejects.toThrow(
      /Unknown step kind/,
    );
  });
});

describe('runGitPushStep', () => {
  test('clones, patches the given field, and commits+pushes', async () => {
    const { GitOpsRepo } = await import('../../src/lib/gitops-repo.js');
    const calls = [];
    const original = {
      ensureClone: GitOpsRepo.ensureClone,
      patchYamlField: GitOpsRepo.patchYamlField,
      commitAndPush: GitOpsRepo.commitAndPush,
    };
    GitOpsRepo.ensureClone = async (...args) => calls.push(['ensureClone', ...args]);
    GitOpsRepo.patchYamlField = async (...args) => calls.push(['patchYamlField', ...args]);
    GitOpsRepo.commitAndPush = async (...args) => calls.push(['commitAndPush', ...args]);

    try {
      const { runGitPushStep } = await import('../../src/lib/walkthrough-steps.js');
      const result = await runGitPushStep({
        kind: 'git-push',
        repoUrl: 'https://example.com/repo.git',
        branch: 'main',
        filePath: 'usecases/demo/rollout.yaml',
        fieldPath: 'spec.template.spec.containers.0.env.0.value',
        value: 'v2',
        commitMessage: 'ship v2',
      });

      expect(calls).toEqual([
        ['ensureClone', 'https://example.com/repo.git', 'main'],
        [
          'patchYamlField',
          'usecases/demo/rollout.yaml',
          'spec.template.spec.containers.0.env.0.value',
          'v2',
        ],
        ['commitAndPush', 'ship v2'],
      ]);
      expect(result).toEqual({
        kind: 'git-push',
        filePath: 'usecases/demo/rollout.yaml',
        fieldPath: 'spec.template.spec.containers.0.env.0.value',
        value: 'v2',
      });
    } finally {
      Object.assign(GitOpsRepo, original);
    }
  });
});

describe('runWaitForSyncStep', () => {
  test('waits for the Application to exist, then force-refreshes, then waits for sync - the ApplicationSet that generates the Application only requeues every ~3min, so a force-refresh immediately after a git-push can race ahead of it existing at all', async () => {
    const { ArgoCdStatus } = await import('../../src/lib/argocd-status.js');
    const calls = [];
    const original = {
      waitForExists: ArgoCdStatus.waitForExists,
      forceRefresh: ArgoCdStatus.forceRefresh,
      waitForSynced: ArgoCdStatus.waitForSynced,
    };
    ArgoCdStatus.waitForExists = async (...args) => calls.push(['waitForExists', ...args]);
    ArgoCdStatus.forceRefresh = async (...args) => calls.push(['forceRefresh', ...args]);
    ArgoCdStatus.waitForSynced = async (...args) => calls.push(['waitForSynced', ...args]);

    try {
      const { runWaitForSyncStep } = await import('../../src/lib/walkthrough-steps.js');
      const result = await runWaitForSyncStep({
        kind: 'wait-for-sync',
        application: 'demo',
        timeout: 120,
      });

      expect(calls).toEqual([
        ['waitForExists', 'demo', { timeout: 120 }],
        ['forceRefresh', 'demo'],
        ['waitForSynced', 'demo', { timeout: 120 }],
      ]);
      expect(result).toEqual({ kind: 'wait-for-sync', application: 'demo', synced: true });
    } finally {
      Object.assign(ArgoCdStatus, original);
    }
  });
});

describe('runPromoteStep', () => {
  test('patches the Rollout to clear its pause', async () => {
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originalKubectl = KubernetesHelper.kubectl;
    const calls = [];
    KubernetesHelper.kubectl = async (args, options) => {
      calls.push({ args, options });
      return { stdout: '', exitCode: 0 };
    };

    try {
      const { runPromoteStep } = await import('../../src/lib/walkthrough-steps.js');
      const result = await runPromoteStep({
        kind: 'promote',
        rollout: 'skygate-canary',
        namespace: 'kgateway-system',
      });

      expect(calls.map(c => c.args)).toEqual([
        [
          'patch',
          'rollout',
          'skygate-canary',
          '-n',
          'kgateway-system',
          '--subresource=status',
          '--type',
          'merge',
          '-p',
          '{"status":{"pauseConditions":null}}',
        ],
        [
          'patch',
          'rollout',
          'skygate-canary',
          '-n',
          'kgateway-system',
          '--type',
          'merge',
          '-p',
          '{"spec":{"paused":false}}',
        ],
      ]);
      expect(result).toEqual({
        kind: 'promote',
        rollout: 'skygate-canary',
        namespace: 'kgateway-system',
        promoted: true,
      });
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
  });
});

describe('runStep dispatch for new kinds', () => {
  test('dispatches git-push, wait-for-sync, and promote', async () => {
    const { GitOpsRepo } = await import('../../src/lib/gitops-repo.js');
    const { ArgoCdStatus } = await import('../../src/lib/argocd-status.js');
    const { KubernetesHelper } = await import('../../src/lib/common.js');
    const originals = {
      ensureClone: GitOpsRepo.ensureClone,
      patchYamlField: GitOpsRepo.patchYamlField,
      commitAndPush: GitOpsRepo.commitAndPush,
      forceRefresh: ArgoCdStatus.forceRefresh,
      waitForSynced: ArgoCdStatus.waitForSynced,
      kubectl: KubernetesHelper.kubectl,
    };
    GitOpsRepo.ensureClone = async () => {};
    GitOpsRepo.patchYamlField = async () => {};
    GitOpsRepo.commitAndPush = async () => {};
    ArgoCdStatus.forceRefresh = async () => {};
    ArgoCdStatus.waitForSynced = async () => {};
    KubernetesHelper.kubectl = async () => ({ stdout: '', exitCode: 0 });

    try {
      const { runStep } = await import('../../src/lib/walkthrough-steps.js');
      const gitPushResult = await runStep(
        {
          kind: 'git-push',
          repoUrl: 'r',
          branch: 'main',
          filePath: 'f',
          fieldPath: 'p',
          value: 'v',
          commitMessage: 'm',
        },
        { credentials: {} },
      );
      expect(gitPushResult.kind).toBe('git-push');

      const syncResult = await runStep(
        { kind: 'wait-for-sync', application: 'demo' },
        { credentials: {} },
      );
      expect(syncResult.kind).toBe('wait-for-sync');

      const promoteResult = await runStep(
        { kind: 'promote', rollout: 'r', namespace: 'n' },
        { credentials: {} },
      );
      expect(promoteResult.kind).toBe('promote');
    } finally {
      Object.assign(GitOpsRepo, originals);
      Object.assign(ArgoCdStatus, originals);
      KubernetesHelper.kubectl = originals.kubectl;
    }
  });
});

describe('resolveVariables', () => {
  test('substitutes a {{vars.NAME}} placeholder from the map', () => {
    const vars = new Map([['apiKey', 'sk-abc123']]);
    expect(resolveVariables('Bearer {{vars.apiKey}}', vars)).toBe('Bearer sk-abc123');
  });

  test('leaves a value with no placeholder completely unchanged', () => {
    expect(resolveVariables('application/json', new Map())).toBe('application/json');
    expect(resolveVariables('application/json', undefined)).toBe('application/json');
  });

  test('substitutes a value that itself contains literal braces without misinterpreting them', () => {
    const vars = new Map([['apiKey', 'weird{token}value']]);
    expect(resolveVariables('{{vars.apiKey}}', vars)).toBe('weird{token}value');
  });

  test('resolves an unset variable name to an empty string, not a literal placeholder', () => {
    expect(resolveVariables('{{vars.missing}}', new Map())).toBe('');
  });
});

describe('variable substitution in steps', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('runHttpStep substitutes {{vars.*}} in a header value', async () => {
    let seenHeaders;
    globalThis.fetch = async (_url, options) => {
      seenHeaders = options.headers;
      return new Response('ok', { status: 200 });
    };

    await runHttpStep(
      { url: 'http://example.com/a', headers: { 'api-key': '{{vars.apiKey}}' } },
      { credentials: {}, variables: new Map([['apiKey', 'secret']]) },
    );

    expect(seenHeaders).toEqual({ 'api-key': 'secret' });
  });

  test('runTrafficSplitStep sends substituted headers on every burst request', async () => {
    const seen = [];
    globalThis.fetch = async (_url, options) => {
      seen.push(options.headers);
      return new Response('{}', { status: 200 });
    };

    await runTrafficSplitStep(
      {
        url: 'http://example.com/a',
        requestCount: 3,
        tallyBy: '$status',
        headers: { 'api-key': '{{vars.apiKey}}' },
      },
      { variables: new Map([['apiKey', 'secret']]) },
    );

    expect(seen).toEqual([
      { 'api-key': 'secret' },
      { 'api-key': 'secret' },
      { 'api-key': 'secret' },
    ]);
  });
});

describe('runTrafficSplitStep status tally', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('tallies by HTTP status code when tallyBy is "$status"', async () => {
    const statuses = [200, 200, 200, 200, 200, 429, 429, 429];
    let i = 0;
    globalThis.fetch = async () => new Response('{}', { status: statuses[i++] });

    const result = await runTrafficSplitStep(
      { url: 'https://example.com', requestCount: statuses.length, tallyBy: '$status' },
      {},
    );

    expect(result.tally).toEqual({ 200: 5, 429: 3 });
  });

  test('honors resolve, rewriting the connection the same way an http step does', async () => {
    let seenRequests = [];
    globalThis.fetch = async (url, options) => {
      seenRequests.push({ url, options });
      return new Response('{}', { status: 200 });
    };

    await runTrafficSplitStep(
      {
        url: 'https://tour.kgw-poc.test/get',
        resolve: 'tour.kgw-poc.test:443:10.0.0.5',
        requestCount: 2,
        tallyBy: '$status',
      },
      {},
    );

    expect(seenRequests).toHaveLength(2);
    for (const { url, options } of seenRequests) {
      expect(url).toBe('https://10.0.0.5/get');
      expect(options.headers.Host).toBe('tour.kgw-poc.test');
      expect(options.tls.serverName).toBe('tour.kgw-poc.test');
    }
  });

  test('honors insecure, rejecting a self-signed server cert anyway (combined with resolve, the same way an http step does)', async () => {
    let seenRequest;
    globalThis.fetch = async (url, options) => {
      seenRequest = { url, options };
      return new Response('{}', { status: 200 });
    };

    await runTrafficSplitStep(
      {
        url: 'https://tour.kgw-poc.test/get',
        resolve: 'tour.kgw-poc.test:443:10.0.0.5',
        insecure: true,
        requestCount: 1,
        tallyBy: '$status',
      },
      {},
    );

    expect(seenRequest.options.tls.rejectUnauthorized).toBe(false);
    expect(seenRequest.options.tls.serverName).toBe('tour.kgw-poc.test');
  });
});
