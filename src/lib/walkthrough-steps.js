import { readFile } from 'fs/promises';
import { isIP } from 'node:net';
import { GitOpsRepo } from './gitops-repo.js';
import { ArgoCdStatus } from './argocd-status.js';
import { KubernetesHelper } from './common.js';
import { FeatureManager } from './feature.js';

/**
 * Executes one walkthrough step and returns a plain result object describing what
 * happened, for the TUI to render. An unexpected HTTP status is still a normal
 * result (passed: false) - only a transport-level failure (network error, unknown
 * step kind) throws.
 */
export async function runStep(step, context) {
  switch (step.kind) {
    case 'http':
      return runHttpStep(step, context);
    case 'traffic-split':
      return runTrafficSplitStep(step, context);
    case 'git-push':
      return runGitPushStep(step, context);
    case 'wait-for-sync':
      return runWaitForSyncStep(step, context);
    case 'promote':
      return runPromoteStep(step, context);
    case 'logs':
      return runLogsStep(step);
    default:
      throw new Error(`Unknown step kind: '${step.kind}'`);
  }
}

/**
 * Substitutes {{vars.NAME}} placeholders from the walkthrough engine's variables map (e.g. a
 * prompt step's submitted API key) - an unset name resolves to '', and a value with no
 * placeholder at all (every existing walkthrough step, today) passes through unchanged.
 */
export function resolveVariables(value, variables) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{vars\.(\w+)\}\}/g, (_match, name) => variables?.get(name) ?? '');
}

async function buildHeaders(step, context) {
  const headers = {};
  for (const [key, value] of Object.entries(step.headers || {})) {
    headers[key] = resolveVariables(value, context?.variables);
  }
  if (step.credential && step.credential !== 'none') {
    const token = await context.credentials.getToken(step.credential);
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

/**
 * Builds an http step's request (method, url, headers), resolving `step.credential` into a
 * Bearer token if set - but does not fire it. Split out from executeHttpRequest so the TUI can
 * show the request (the curl line) before the request is actually sent, rather than only after
 * it's already resolved. `bodyBytes: N` sends a body of N filler bytes, for size-limit checks.
 * @throws {Error} if both body and bodyBytes are set
 */
export async function buildHttpRequest(step, context) {
  if (step.body !== undefined && step.bodyBytes !== undefined) {
    throw new Error(`Step '${step.label}' sets both body and bodyBytes`);
  }
  const method = step.method || 'GET';
  const headers = await buildHeaders(step, context);
  const request = { method, url: step.url, headers };
  if (step.body !== undefined) request.body = step.body;
  if (step.bodyBytes !== undefined) request.body = 'a'.repeat(step.bodyBytes);
  return request;
}

const DNS_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/i;
const GATEWAY_ADDRESS_TIMEOUT_SECONDS = 30;

/**
 * Overrides a request's DNS resolution the way curl's `--resolve host:port:addr` does: connects
 * directly to `address` while preserving the original host in the `Host` header and the TLS SNI
 * (`serverName`), so a Gateway listener routing by hostname still sees the real hostname.
 * @throws {Error} if `address` is not an IP or DNS name - assigning anything else to
 *   `URL.hostname` is a silent no-op, which would send the request to the original host instead
 */
function applyResolve(url, address) {
  if (!isIP(address) && !DNS_NAME.test(address)) {
    throw new Error(
      `Cannot connect to '${address}' in place of ${new URL(url).hostname}: not an IP address or hostname`,
    );
  }
  const target = new URL(url);
  const originalHost = target.hostname;
  const hostHeader = target.host;
  target.hostname = isIP(address) === 6 ? `[${address}]` : address;
  return { url: target.toString(), hostHeader, serverName: originalHost };
}

/**
 * The address a step connects to instead of its URL's host: the LoadBalancer address of
 * `resolveGateway`'s Gateway, looked up live, or the address part of a curl-style `resolve`.
 * @returns {Promise<?string>} null when the step sets neither
 * @throws {Error} if both are set, or `resolve` is malformed or names a different host
 */
async function overrideAddress(step, url) {
  if (step.resolve && step.resolveGateway)
    throw new Error(`Step '${step.label}' sets both resolve and resolveGateway`);
  if (step.resolveGateway) {
    const { name, namespace = FeatureManager.getDefaultNamespace() } = step.resolveGateway;
    // A dedicated Gateway's Service shares its name (see DedicatedGateway.install).
    return KubernetesHelper.getLoadBalancerAddress(
      namespace,
      name,
      GATEWAY_ADDRESS_TIMEOUT_SECONDS,
    );
  }
  if (!step.resolve) return null;

  const [host, port, ...addressParts] = step.resolve.split(':');
  if (!host || !port || addressParts.length === 0) {
    throw new Error(
      `Step '${step.label}' resolve '${step.resolve}' is not in host:port:address form`,
    );
  }
  if (host !== new URL(url).hostname) {
    throw new Error(`Step '${step.label}' resolve host '${host}' does not match its URL's host`);
  }
  return addressParts.join(':');
}

/**
 * Reads a kubernetes.io/tls Secret's certificate and key straight from the cluster - the
 * cert-manager-issued client cert an mTLS step presents, never written to disk.
 * @returns {Promise<{cert: string, key: string}>}
 * @throws {Error} if the Secret can't be read or lacks tls.crt/tls.key
 */
async function readClientCertSecret({ name, namespace = FeatureManager.getDefaultNamespace() }) {
  const result = await KubernetesHelper.kubectl(
    ['get', 'secret', name, '-n', namespace, '-o', 'json', '--request-timeout=10s'],
    {
      ignoreError: true,
      timeout: 15000,
    },
  );
  const data = result?.exitCode === 0 && result.stdout ? JSON.parse(result.stdout).data : null;
  if (!data?.['tls.crt'] || !data?.['tls.key']) {
    throw new Error(
      `Client certificate Secret '${namespace}/${name}' not found or missing tls.crt/tls.key`,
    );
  }
  const decode = value => Buffer.from(value, 'base64').toString('utf8');
  return { cert: decode(data['tls.crt']), key: decode(data['tls.key']) };
}

/**
 * Builds the `tls` option `fetch` needs for `insecure` and/or a client cert/key - undefined when
 * neither applies. The client cert comes from local files (`clientCertRef`/`clientKeyRef`) or a
 * cluster Secret (`clientCertSecret`).
 * @throws {Error} if the client cert is configured inconsistently, or can't be read
 */
async function buildTlsOptions(step) {
  if (!!step.clientCertRef !== !!step.clientKeyRef) {
    throw new Error(
      `Step '${step.label}' must set both clientCertRef and clientKeyRef, or neither`,
    );
  }
  if (step.clientCertRef && step.clientCertSecret) {
    throw new Error(`Step '${step.label}' sets both clientCertRef and clientCertSecret`);
  }
  if (!step.insecure && !step.clientCertRef && !step.clientCertSecret) return undefined;
  const tls = {};
  if (step.insecure) tls.rejectUnauthorized = false;
  if (step.clientCertRef) {
    tls.cert = await readFile(step.clientCertRef, 'utf8');
    tls.key = await readFile(step.clientKeyRef, 'utf8');
  }
  if (step.clientCertSecret) Object.assign(tls, await readClientCertSecret(step.clientCertSecret));
  return tls;
}

/**
 * `fetch`'s `tls` option (insecure, SNI, client cert) is Bun-only; Node's fetch ignores it, so an
 * mTLS step would silently send no client cert and a rejected-cert step could pass for the wrong
 * reason.
 * @throws {Error} when a step needs TLS options and this isn't running under Bun
 */
export function assertTlsOptionsSupported(step, versions = process.versions) {
  if (!versions.bun) {
    throw new Error(
      `Step '${step.label}' needs TLS options only Bun's fetch supports - run kgwfk with Bun (bun src/cli.js)`,
    );
  }
}

/** The URL, headers, and `tls` option a step's request is actually sent with, after any address override. */
async function connectionTarget(step, url, headers) {
  const tls = await buildTlsOptions(step);
  if (tls || step.resolve || step.resolveGateway) assertTlsOptionsSupported(step);
  const address = await overrideAddress(step, url);
  if (!address) return { url, headers, tls };
  const resolved = applyResolve(url, address);
  return {
    url: resolved.url,
    headers: { ...headers, Host: resolved.hostHeader },
    tls: { ...tls, serverName: resolved.serverName },
  };
}

/**
 * Fires an already-built http request and returns the full result.
 * `step.expectConnectionFailure` declares the request should fail to even connect (e.g. a
 * Gateway listener was removed) - without it, a connection failure still throws (a real
 * transport error, not a walkthrough outcome to render). Resolving where to connect (address
 * override, client cert files) happens before that, so a misconfigured step always throws
 * rather than passing as an "expected" connection failure.
 */
export async function executeHttpRequest(step, request) {
  const target = await connectionTarget(step, request.url, request.headers);
  const fetchOptions = { method: request.method, headers: target.headers };
  if (request.body !== undefined) fetchOptions.body = request.body;
  if (target.tls) fetchOptions.tls = target.tls;

  const forward = await openPortForward(step, target.url);
  try {
    return await sendHttpRequest(step, request, target.url, fetchOptions);
  } finally {
    forward?.close();
  }
}

/**
 * Starts the `kubectl port-forward` an http step's `portForward` declares, for a port that's
 * only reachable from inside the cluster (e.g. Envoy's admin port).
 * @returns {Promise<?{close: function(): void}>} null when the step declares none
 * @throws {Error} if the step's URL doesn't target that same local port
 */
async function openPortForward(step, url) {
  if (!step.portForward) return null;
  const { deployment, port, namespace = FeatureManager.getDefaultNamespace() } = step.portForward;
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) || Number(target.port) !== port) {
    throw new Error(`Step '${step.label}' forwards port ${port} but requests ${target.host}`);
  }
  return KubernetesHelper.portForward(namespace, `deployment/${deployment}`, port);
}

async function sendHttpRequest(step, request, url, fetchOptions) {
  let response;
  try {
    response = await fetch(url, fetchOptions);
  } catch (error) {
    if (!step.expectConnectionFailure) throw error;
    return {
      kind: 'http',
      request,
      status: null,
      expectStatus: step.expectStatus,
      expectResponseHeader: step.expectResponseHeader,
      passed: true,
      body: error.message,
    };
  }

  const body = await response.text();
  const headers = Object.fromEntries(response.headers.entries());
  const statusMatches = step.expectStatus === undefined || response.status === step.expectStatus;
  const headerMatches =
    !step.expectResponseHeader ||
    headers[step.expectResponseHeader.name.toLowerCase()] === step.expectResponseHeader.value;
  return {
    kind: 'http',
    request,
    status: response.status,
    expectStatus: step.expectStatus,
    expectResponseHeader: step.expectResponseHeader,
    passed: step.expectConnectionFailure ? false : statusMatches && headerMatches,
    body,
    headers,
  };
}

/** Builds and immediately fires an http request in one call - for callers with no separate preview stage. */
export async function runHttpStep(step, context) {
  const request = await buildHttpRequest(step, context);
  return executeHttpRequest(step, request);
}

/**
 * Builds a traffic-split step's request (method, url, headers, body), resolving any
 * credential - but does not fire it. Split out from executeTrafficSplitRequest so the TUI can
 * show the request before any of the `step.requestCount` copies are actually sent, mirroring
 * buildHttpRequest/executeHttpRequest.
 */
export async function buildTrafficSplitRequest(step, context) {
  const method = step.method || 'GET';
  const headers = await buildHeaders(step, context);
  const request = { method, url: step.url, headers };
  if (step.body !== undefined) request.body = step.body;
  return request;
}

/**
 * Fires an already-built traffic-split request `step.requestCount` times and tallies responses
 * - by `step.tallyBy`'s JSON body field, or by HTTP status code when `tallyBy` is the sentinel
 * '$status' (used for a rate-limit burst, where a 429 may have no parseable JSON body). Honors
 * the same address override (`resolve`/`resolveGateway`) and `insecure` an `http` step does - a
 * fixed example hostname never resolves over real DNS and its dedicated Gateway serves a
 * self-signed cert.
 */
export async function executeTrafficSplitRequest(step, request) {
  const tally = {};
  const target = await connectionTarget(step, request.url, request.headers);
  const fetchOptions = { method: request.method, headers: target.headers };
  if (request.body !== undefined) fetchOptions.body = request.body;
  if (target.tls) fetchOptions.tls = target.tls;
  for (let i = 0; i < step.requestCount; i++) {
    const response = await fetch(target.url, fetchOptions);
    const bucket =
      step.tallyBy === '$status'
        ? String(response.status)
        : ((await response.json())[step.tallyBy] ?? 'unknown');
    tally[bucket] = (tally[bucket] || 0) + 1;
  }
  return { kind: 'traffic-split', request, tally, requestCount: step.requestCount };
}

/**
 * Builds and immediately fires a traffic-split step in one call - for callers (e.g. `runStep`)
 * with no separate preview stage.
 */
export async function runTrafficSplitStep(step, context) {
  const request = await buildTrafficSplitRequest(step, context);
  return executeTrafficSplitRequest(step, request);
}

const LOG_PREVIEW_LINES = 10;

/** The `kubectl logs` args a `logs` step reads - shared with the runbook renderer so both run the same command. */
export function buildLogsArgs(step) {
  const { deployment, namespace = FeatureManager.getDefaultNamespace(), tail, since } = step;
  const args = ['logs', `deployment/${deployment}`, '-n', namespace];
  if (tail !== undefined) args.push(`--tail=${tail}`);
  if (since !== undefined) args.push(`--since=${since}`);
  return args;
}

/**
 * Reads a Deployment's recent logs, keeping only lines containing `step.match` when set.
 * `expectMinMatches` makes the step a check (e.g. "the backend saw at least 4 attempts"): it
 * passes only when at least that many lines match.
 */
export async function runLogsStep(step) {
  const { stdout } = await KubernetesHelper.kubectl(buildLogsArgs(step));
  const lines = stdout.split('\n').filter(Boolean);
  const matched = step.match ? lines.filter(line => line.includes(step.match)) : lines;
  return {
    kind: 'logs',
    lines: matched.slice(-LOG_PREVIEW_LINES),
    matchCount: matched.length,
    expectMinMatches: step.expectMinMatches,
    passed: step.expectMinMatches === undefined || matched.length >= step.expectMinMatches,
  };
}

/**
 * Mutates one field in an already-committed GitOps-repo file and pushes it - the "ship a new
 * version" beat of a progressive-delivery screen. Not safe to re-run (a second push of the
 * same change either no-ops confusingly or conflicts), but the engine already never re-fires
 * a step once it has a result, so no extra guard is needed here.
 */
export async function runGitPushStep(step) {
  await GitOpsRepo.ensureClone(step.repoUrl, step.branch);
  await GitOpsRepo.patchYamlField(step.filePath, step.fieldPath, step.value);
  await GitOpsRepo.commitAndPush(step.commitMessage);
  return {
    kind: 'git-push',
    filePath: step.filePath,
    fieldPath: step.fieldPath,
    value: step.value,
  };
}

/**
 * Waits for the Application to exist, forces ArgoCD to re-check the live cluster state, then
 * polls until it reports Synced. Deliberately does not require Healthy: a canary Rollout
 * intentionally paused mid-step reports health Progressing, which would make the stricter
 * waitForHealthy contract never resolve during a canary demo.
 *
 * The Application is generated by an ApplicationSet's git-directory generator, which only
 * requeues every ~3min by default - immediately after this screen's own git-push, the
 * Application may not exist yet at all, and forceRefresh fails outright with "not found"
 * rather than just finding nothing to sync (the same race this fixed for usecase deploys).
 */
export async function runWaitForSyncStep(step) {
  const timeout = step.timeout ?? 300;
  await ArgoCdStatus.waitForExists(step.application, { timeout });
  await ArgoCdStatus.forceRefresh(step.application);
  await ArgoCdStatus.waitForSynced(step.application, { timeout });
  return { kind: 'wait-for-sync', application: step.application, synced: true };
}

/**
 * Clears a paused Rollout's pause so the canary controller proceeds to its next step (or to
 * fully stable if it was the last step). Uses a direct kubectl patch rather than the
 * `kubectl-argo-rollouts` CLI plugin, which is a separate binary not guaranteed to be on the
 * presenter's machine.
 */
export async function runPromoteStep(step) {
  // Kubernetes treats `status` as a separate subresource on Rollout (standard for
  // controller-runtime CRDs) - a patch to the main resource endpoint silently drops any
  // `status` changes, so pauseConditions and paused must be cleared via two separate calls.
  await KubernetesHelper.kubectl([
    'patch',
    'rollout',
    step.rollout,
    '-n',
    step.namespace,
    '--subresource=status',
    '--type',
    'merge',
    '-p',
    '{"status":{"pauseConditions":null}}',
  ]);
  await KubernetesHelper.kubectl([
    'patch',
    'rollout',
    step.rollout,
    '-n',
    step.namespace,
    '--type',
    'merge',
    '-p',
    '{"spec":{"paused":false}}',
  ]);
  return { kind: 'promote', rollout: step.rollout, namespace: step.namespace, promoted: true };
}
