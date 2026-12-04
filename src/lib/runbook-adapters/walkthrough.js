import { readFile } from 'fs/promises';
import yaml from 'js-yaml';
import { WalkthroughManager } from '../walkthroughs.js';
import { WalkthroughSchema } from '../walkthrough-schema.js';
import { EnvironmentManager } from '../environment.js';
import { FeatureManager } from '../feature.js';
import { GitOpsRepo } from '../gitops-repo.js';
import { buildLogsArgs } from '../walkthrough-steps.js';
import {
  renderFeatureOrSidecar,
  renderFeatureCleanup,
  featureEnvVarsFor,
  featureEnvExportsFor,
} from './feature-render.js';
import { escapeMarkdownHtml } from './md.js';

/**
 * Author text for the reader: the live tour logs in through a browser, the runbook through a
 * password grant, so "browser login" reads as plain "login"; raw HTML is escaped.
 */
function readerText(text) {
  return escapeMarkdownHtml(text.replace(/\bbrowser login\b/g, 'login'));
}

/** `apiKey` -> `API_KEY`: the shell variable a prompt step's value lives in for the reader. */
function shellVarName(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toUpperCase();
}

/**
 * Replaces `{{vars.NAME}}` - a prompt-step's collected variable, substituted at RUN time by the
 * live engine (walkthrough-steps.js's own `resolveVariables`) - with the `${NAME}` shell variable
 * the reader's prompt step sets. The raw engine syntax must never leak into a command verbatim.
 */
function humanizeVarRefs(value) {
  return typeof value === 'string'
    ? value.replace(/\{\{vars\.(\w+)\}\}/g, (_, name) => `\${${shellVarName(name)}}`)
    : value;
}

// The shell variable a `local-jwt` credential's token is minted into by the runbook commands of
// the feature that owns the signing key (auth-jwt-local's sidecar exports it).
const LOCAL_JWT_TOKEN_VAR = 'TOKEN';

/** The shell variable a logged-in credential's access token is kept in, e.g. `DEMO_VIEWER_TOKEN`. */
function loginTokenVar(credential) {
  return `${shellVarName(credential)}_TOKEN`;
}

/** The password variable of a realm user, e.g. `WALKTHROUGH_DEMO_VIEWER_PASSWORD` for `demo-viewer`. */
function loginPasswordVar(credential) {
  return `WALKTHROUGH_${shellVarName(credential)}_PASSWORD`;
}

/** Whether a step's credential is one the reader mints locally rather than logs in for. */
function isLocalJwt(step, credentials) {
  return credentials?.[step.credential]?.type === 'local-jwt';
}

/**
 * Builds the `-H "..."` curl header lines for a step, plus (when the step carries a credential)
 * an `Authorization: Bearer` line - the token variable a login prerequisite sets for an OIDC
 * credential, or the already minted `${TOKEN}` for a `local-jwt` one. Shared by `http` and `traffic-split` steps so a
 * credential/variable-templated header renders consistently between the two.
 */
function buildHeaderLines(step, credentials) {
  // Double quotes, not single: a reader who exports a `${PLACEHOLDER}` (e.g. a domain) gets it
  // expanded by the shell; single quotes would send the literal placeholder text.
  const headerLines = Object.entries(step.headers || {}).map(
    ([key, value]) => `-H "${key}: ${humanizeVarRefs(value)}"`,
  );
  // `step.credential` is never resolved here (no CredentialManager.getToken call) - the placeholder
  // is the whole point: this doc must never carry a real token or auth-jwt-realm's demo passwords.
  if (step.credential && step.credential !== 'none') {
    const tokenVar = isLocalJwt(step, credentials)
      ? LOCAL_JWT_TOKEN_VAR
      : loginTokenVar(step.credential);
    headerLines.push(`-H "Authorization: Bearer \${${tokenVar}}"`);
  }
  return headerLines;
}

/** Joins curl invocation lines with a trailing backslash continuation. */
function joinCurlLines(parts, indent = '  ') {
  return parts.map((line, i) => (i < parts.length - 1 ? `${line} \\` : line)).join(`\n${indent}`);
}

/**
 * The `--resolve` flag for a step's address override: a `resolveGateway` step connects to the
 * `${LB_IP}` its screen's lookup command (see `stepPrerequisites`) exported; a `resolve` step
 * renders its literal value.
 * @returns {?string}
 */
function resolveFlag(step, url) {
  if (step.resolveGateway) {
    const target = new URL(url);
    const port = target.port || (target.protocol === 'https:' ? '443' : '80');
    return `--resolve "${target.hostname}:${port}:\${LB_IP}"`;
  }
  return step.resolve ? `--resolve "${humanizeVarRefs(step.resolve)}"` : null;
}

/**
 * Commands a reader must run before a step's own curl, each with a `slot` naming the shell state
 * it sets and a `key` identifying the value. `generate` renders one only when its slot doesn't
 * already hold that key in the current screen, so a lookup runs once per screen yet re-runs if a
 * later step needs a different Gateway's address.
 * @returns {Array<{slot: string, key: string, markdown: string}>}
 */
function stepPrerequisites(step, credentials) {
  const prerequisites = [];
  const credential = credentials?.[step.credential];
  if (credential?.issuerUrl) {
    const tokenVar = loginTokenVar(step.credential);
    prerequisites.push({
      slot: tokenVar,
      key: credential.issuerUrl,
      markdown: [
        `Log in as \`${step.credential}\` and keep the access token in \`${tokenVar}\`:`,
        '',
        '```bash',
        `export ${tokenVar}=$(curl -s "${credential.issuerUrl}/protocol/openid-connect/token" \\`,
        `  -d grant_type=password -d client_id=${credential.clientId} -d username=${step.credential} \\`,
        `  --data-urlencode "password=\${${loginPasswordVar(step.credential)}}" | jq -r .access_token)`,
        '```',
      ].join('\n'),
    });
  }
  if (step.resolveGateway) {
    const { name, namespace = FeatureManager.getDefaultNamespace() } = step.resolveGateway;
    prerequisites.push({
      slot: 'LB_IP',
      key: `${namespace}/${name}`,
      markdown: [
        `Look up the \`${name}\` Gateway's LoadBalancer address:`,
        '',
        '```bash',
        `export LB_IP=$(kubectl get svc ${name} -n ${namespace} -o jsonpath='{.status.loadBalancer.ingress[0].ip}{.status.loadBalancer.ingress[0].hostname}')`,
        '```',
      ].join('\n'),
    });
  }
  if (step.clientCertSecret) {
    const { name, namespace = FeatureManager.getDefaultNamespace() } = step.clientCertSecret;
    const key = `${namespace}/${name}`;
    prerequisites.push({
      slot: `client-cert:${key}`,
      key,
      markdown: [
        `Save the \`${name}\` client certificate and key from its Secret:`,
        '',
        '```bash',
        `kubectl get secret ${name} -n ${namespace} -o jsonpath='{.data.tls\\.crt}' | base64 -d > ${name}.crt`,
        `kubectl get secret ${name} -n ${namespace} -o jsonpath='{.data.tls\\.key}' | base64 -d > ${name}.key`,
        '```',
      ].join('\n'),
    });
  }
  if (step.portForward) {
    const { deployment, port, namespace = FeatureManager.getDefaultNamespace() } = step.portForward;
    prerequisites.push({
      slot: `port-forward:${port}`,
      key: `${namespace}/${deployment}`,
      markdown: [
        `In a separate terminal, forward local port ${port} to the \`${deployment}\` deployment and leave it running:`,
        '',
        '```bash',
        `kubectl port-forward deployment/${deployment} -n ${namespace} ${port}:${port}`,
        '```',
      ].join('\n'),
    });
  }
  return prerequisites;
}

/**
 * Identifies a feature instance across a walkthrough's setups and teardowns: a teardown removes
 * the setup with the same feature name and instanceName.
 */
function instanceKey(ref) {
  return `${ref.name}:${ref.config?.instanceName ?? ''}`;
}

/** Single-quotes a value for a POSIX shell. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** The `kubectl logs` command a `logs` step runs (piped through `grep -cF` when it counts matches), with its expected outcome. */
function renderLogsStep(step) {
  const logs = `kubectl ${buildLogsArgs(step).join(' ')}`;
  const command = step.match ? `${logs} | grep -F ${shellQuote(step.match)}` : logs;
  const parts = [`**${readerText(step.label)}**`, '', '```bash', command, '```'];
  if (step.expectMinMatches !== undefined) {
    parts.push(
      '',
      `Expected: at least ${step.expectMinMatches} matching line${step.expectMinMatches === 1 ? '' : 's'}.`,
    );
  }
  return parts.join('\n');
}

/** The curl `--cert`/`--key` flags for a step's client certificate, from local files or a saved Secret. */
function clientCertFlags(step) {
  if (step.clientCertSecret)
    return `--cert ${step.clientCertSecret.name}.crt --key ${step.clientCertSecret.name}.key`;
  if (step.clientCertRef && step.clientKeyRef)
    return `--cert ${step.clientCertRef} --key ${step.clientKeyRef}`;
  return null;
}

/**
 * A step's URL as it goes inside a double-quoted curl argument.
 * @throws {Error} if it holds whitespace or quotes - curl rejects such a URL as malformed, so the
 *   step author must URL-encode it (which the live engine's fetch needs too)
 */
function curlUrl(step) {
  const url = humanizeVarRefs(step.url);
  if (/[\s"'`]/.test(url)) throw new Error(`Step '${step.label}' URL must be URL-encoded: ${url}`);
  return url;
}

/** Builds the `curl` command line(s) an `http` step's `buildHttpRequest` would send - never a live credential. */
function renderHttpStep(step, credentials) {
  const method = step.method || 'GET';
  const url = curlUrl(step);

  const curlParts = [`curl -X ${method} "${url}"`];
  const resolve = resolveFlag(step, step.url);
  if (resolve) curlParts.push(resolve);
  if (step.insecure) curlParts.push('-k');
  const certFlags = clientCertFlags(step);
  if (certFlags) curlParts.push(certFlags);
  if (step.body !== undefined) curlParts.push(`-d '${step.body}'`);
  if (step.bodyBytes !== undefined)
    curlParts.push(`-d "$(printf 'a%.0s' $(seq 1 ${step.bodyBytes}))"`);
  curlParts.push(...buildHeaderLines(step, credentials));

  const curl = joinCurlLines(curlParts);

  const parts = [`**${readerText(step.label)}**`, '', '```bash', curl, '```'];
  if (step.credential && step.credential !== 'none') {
    const tokenVar = isLocalJwt(step, credentials)
      ? LOCAL_JWT_TOKEN_VAR
      : loginTokenVar(step.credential);
    parts.push('', `Sends the access token held in \`\${${tokenVar}}\`.`);
  }
  if (step.expectStatus !== undefined) {
    parts.push('', `Expected response: \`HTTP ${step.expectStatus}\`.`);
  }
  if (step.expectResponseHeader) {
    parts.push(
      '',
      `Expected response header: \`${step.expectResponseHeader.name}: ${step.expectResponseHeader.value}\`.`,
    );
  }
  if (step.expectConnectionFailure) {
    // Default wording assumes the common case (a listener was removed, so there's truly nothing
    // left to connect to) - a step whose failure has a different shape (e.g. an active TLS
    // handshake rejection, where something IS listening) sets connectionFailureReason to say so.
    const reason = step.connectionFailureReason || 'nothing is listening anymore';
    parts.push('', `Expected outcome: the connection fails outright (${reason}).`);
  }
  return parts.join('\n');
}

/**
 * Describes a burst of requests and how the responses are tallied, then renders a runnable bash
 * loop approximating `runTrafficSplitStep`: fires `requestCount` requests and tallies by HTTP
 * status (`tallyBy: '$status'`) or by a `jq`-extracted JSON response field, the same branch the
 * real executor takes. Reuses `buildHeaderLines`/`humanizeVarRefs` so a credential/variable-
 * templated header renders identically to an `http` step's. Tallies with `sort | uniq -c`
 * rather than an associative array, which needs bash 4+ (macOS ships bash 3.2).
 */
function renderTrafficSplitStep(step, credentials) {
  const url = curlUrl(step);
  const headerLines = buildHeaderLines(step, credentials);
  const byStatus = step.tallyBy === '$status';

  const curlParts = byStatus
    ? [`curl -s -o /dev/null -w '%{http_code}\\n' "${url}"`]
    : [`curl -s "${url}"`];
  const resolve = resolveFlag(step, step.url);
  if (resolve) curlParts.push(resolve);
  if (step.insecure) curlParts.push('-k');
  curlParts.push(...headerLines);
  const extract = byStatus ? '' : ` | jq -r '.${step.tallyBy} // "unknown"'`;

  return [
    `**${readerText(step.label)}**`,
    '',
    `Fires ${step.requestCount} requests against \`${url}\`, counting responses by ${byStatus ? 'HTTP status' : `\`${step.tallyBy}\``}.`,
    '',
    '```bash',
    `for i in $(seq 1 ${step.requestCount}); do`,
    `  ${joinCurlLines(curlParts, '    ')}${extract}`,
    'done | sort | uniq -c',
    '```',
  ].join('\n');
}

/** Reads a value the live engine prompts for into the shell variable later steps reference. */
function renderPromptStep(step) {
  const name = shellVarName(step.variableName);
  const flags = step.mask ? '-rs' : '-r';
  return [
    `**${readerText(step.label)}**`,
    '',
    `Enter the value${step.mask ? ' (input is hidden)' : ''}; later steps read it from \`\${${name}}\`.`,
    '',
    '```bash',
    `printf '%s: ' ${shellQuote(step.label)}; read ${flags} ${name}; echo; export ${name}`,
    '```',
  ].join('\n');
}

/** The exact two `kubectl patch rollout` commands `runPromoteStep` issues, with rollout/namespace substituted. */
function renderPromoteStep(step) {
  const cmds = [
    `kubectl patch rollout ${step.rollout} -n ${step.namespace} --subresource=status --type merge -p '{"status":{"pauseConditions":null}}'`,
    `kubectl patch rollout ${step.rollout} -n ${step.namespace} --type merge -p '{"spec":{"paused":false}}'`,
  ];
  return [`**${readerText(step.label)}**`, '', '```bash', ...cmds, '```'].join('\n');
}

/** The authenticated clone URL for a GitOps repo: the reader's `${GITHUB_TOKEN}` spliced into an https URL. */
function gitopsRemote(repoUrl) {
  const variable = repoUrl.match(/^\$\{(\w+)\}$/)?.[1];
  if (variable) return `https://x-access-token:\${GITHUB_TOKEN}@\${${variable}#https://}.git`;
  if (!repoUrl.startsWith('https://')) return repoUrl;
  return `https://x-access-token:\${GITHUB_TOKEN}@${repoUrl.slice('https://'.length).replace(/\.git$/, '')}.git`;
}

/** A `yq` expression assigning `value` at the dotted `fieldPath` (numeric segments index arrays). */
function yqAssignment(fieldPath, value) {
  const path = fieldPath
    .split('.')
    .map(segment => (/^\d+$/.test(segment) ? `[${segment}]` : `.${segment}`))
    .join('');
  return `${path} = ${JSON.stringify(value)}`;
}

/** The commands `runGitPushStep` runs: refresh the working copy, set one field, commit, push. */
function renderGitPushStep(step) {
  const workDir = '"${KGW_FK_GITOPS_DIR}"';
  const gitDir = '"${KGW_FK_GITOPS_DIR}/.git"';
  const file = `"\${KGW_FK_GITOPS_DIR}/${step.filePath}"`;
  return [
    `**${readerText(step.label)}**`,
    '',
    `Sets \`${step.fieldPath}\` in \`${step.filePath}\` of the GitOps repo to \`${step.value}\` and pushes it. This assumes the repo's tree is tracked by an ArgoCD ApplicationSet and already holds that file (the matching setup commits its manifests there). Needs \`git\` and \`yq\` v4.`,
    '',
    '```bash',
    'export KGW_FK_GITOPS_DIR="${KGW_FK_GITOPS_DIR:-./gitops-work}"',
    `[ -d ${gitDir} ] || git clone --branch ${shellQuote(step.branch)} "${gitopsRemote(step.repoUrl)}" ${workDir}`,
    `git -C ${workDir} pull --ff-only origin ${shellQuote(step.branch)}`,
    `yq -i ${shellQuote(yqAssignment(step.fieldPath, step.value))} ${file}`,
    `git -C ${workDir} add -A`,
    `git -C ${workDir} commit -m ${shellQuote(step.commitMessage)}`,
    `git -C ${workDir} push origin HEAD`,
    '```',
  ].join('\n');
}

/** The commands `runWaitForSyncStep` runs: wait for the Application to exist, hard-refresh it, wait for Synced. */
function renderWaitForSyncStep(step) {
  const app = `application.argoproj.io/${step.application}`;
  return [
    `**${readerText(step.label)}**`,
    '',
    `Waits for ArgoCD to generate the \`${step.application}\` Application (its ApplicationSet requeues about every 3 minutes), forces a re-check so a stale status is never read, then waits for it to report \`Synced\`.`,
    '',
    '```bash',
    `until kubectl get ${app} -n argocd >/dev/null 2>&1; do sleep 3; done`,
    `kubectl annotate ${app} -n argocd argocd.argoproj.io/refresh=hard --overwrite`,
    `kubectl wait ${app} -n argocd --for=jsonpath='{.status.sync.status}'=Synced --timeout=300s`,
    '```',
  ].join('\n');
}

/** Dispatches a screen's step to its kind-specific renderer, mirroring `runStep`'s switch (plus `prompt`, which `runStep` never handles - the engine fires it via `submitPromptValue` instead). */
function renderStep(step, credentials) {
  switch (step.kind) {
    case 'http':
      return renderHttpStep(step, credentials);
    case 'traffic-split':
      return renderTrafficSplitStep(step, credentials);
    case 'prompt':
      return renderPromptStep(step);
    case 'promote':
      return renderPromoteStep(step);
    case 'logs':
      return renderLogsStep(step);
    case 'git-push':
      return renderGitPushStep(step);
    case 'wait-for-sync':
      return renderWaitForSyncStep(step);
    default:
      throw new Error(`Unknown step kind: '${step.kind}'`);
  }
}

/**
 * Renders a Walkthrough document's customer-facing content: `preProvision` features, then each
 * screen's heading/narration, teardown commands, setup, and steps in order. `cleanup()` renders
 * what a complete run leaves applied.
 */
export class WalkthroughAdapter {
  /**
   * @param {string} walkthroughName - Walkthrough metadata.name
   * @param {number} labNum - reserved for caller-side lab numbering (Task 10/11); unused here
   * @param {string} [projectRoot=process.cwd()] - root directory for locating the walkthrough and feature sidecars
   * @param {number} [headingLevel=2] - markdown heading level for each screen title, so the
   *   caller can nest screens one level below its own enclosing heading
   * @param {string} [groupHeading] - when set, rendered one level above the screens and just
   *   before the first, so a caller with no heading of its own (a standalone walkthrough) groups
   *   its screens the way a use case's "Test It" section does
   * @returns {Promise<string>} rendered markdown
   * @throws {Error} if no walkthrough named `walkthroughName` is found under `projectRoot`
   */
  static async generate(
    walkthroughName,
    labNum,
    projectRoot = process.cwd(),
    headingLevel = 2,
    groupHeading = null,
  ) {
    const walkthrough = await this._find(walkthroughName, projectRoot);

    const sections = [];

    for (const featureRef of walkthrough.preProvision || []) {
      sections.push(
        await renderFeatureOrSidecar(featureRef.name, featureRef.config || {}, projectRoot),
      );
    }

    // Which screen applied each feature instance, so a teardown names what it removes.
    const appliedBy = new Map();
    for (const [index, screen] of (walkthrough.screens || []).entries()) {
      if (index === 0 && groupHeading)
        sections.push(`${'#'.repeat(headingLevel - 1)} ${groupHeading}`);
      sections.push(
        `${'#'.repeat(headingLevel)} ${escapeMarkdownHtml(screen.title)}\n\n${readerText((screen.narration || '').trim())}`,
      );
      for (const featureRef of screen.teardown || []) {
        const commands = await renderFeatureCleanup(
          featureRef.name,
          featureRef.config || {},
          projectRoot,
        );
        if (!commands) continue;
        const owner = appliedBy.get(instanceKey(featureRef));
        const lead = owner
          ? `First remove what *${escapeMarkdownHtml(owner)}* applied:`
          : `First remove \`${featureRef.name}\`:`;
        sections.push(`${lead}\n\n${commands}`);
      }
      for (const featureRef of screen.setup || []) {
        appliedBy.set(instanceKey(featureRef), screen.title);
        sections.push(
          await renderFeatureOrSidecar(featureRef.name, featureRef.config || {}, projectRoot),
        );
      }
      const slots = new Map();
      for (const step of screen.steps || []) {
        for (const { slot, key, markdown } of stepPrerequisites(step, walkthrough.credentials)) {
          if (slots.get(slot) === key) continue;
          slots.set(slot, key);
          sections.push(markdown);
        }
        sections.push(renderStep(step, walkthrough.credentials));
      }
    }

    return sections.join('\n\n');
  }

  /**
   * The placeholder mapping of this walkthrough's own `spec.environment`, which can differ from
   * the Profile's, so the runbook defines every variable the walkthrough references.
   * @param {string} walkthroughName - Walkthrough metadata.name
   * @param {string} [projectRoot=process.cwd()]
   * @returns {Promise<Array<{placeholder: string, value: string, path: string}>>}
   */
  static async environmentMapping(walkthroughName, projectRoot = process.cwd()) {
    return (await this._find(walkthroughName, projectRoot)).environmentMapping;
  }

  /**
   * @param {string} walkthroughName - Walkthrough metadata.name
   * @param {string} [projectRoot=process.cwd()]
   * @returns {Promise<string>} the walkthrough's description with raw HTML escaped, empty when it has none
   */
  static async description(walkthroughName, projectRoot = process.cwd()) {
    const walkthrough = await this._find(walkthroughName, projectRoot);
    return escapeMarkdownHtml(walkthrough.description || '');
  }

  /**
   * Renders the commands removing everything a complete run leaves applied: every `preProvision`
   * and screen `setup` feature instance no later screen tears down, latest first.
   * @param {string} walkthroughName - Walkthrough metadata.name
   * @param {string} [projectRoot=process.cwd()]
   * @returns {Promise<string>} markdown, empty when nothing is left applied
   */
  static async cleanup(walkthroughName, projectRoot = process.cwd()) {
    const walkthrough = await this._find(walkthroughName, projectRoot);
    const live = new Map();
    const apply = ref => {
      // Re-inserting moves a re-applied instance to the end, so it is removed first.
      live.delete(instanceKey(ref));
      live.set(instanceKey(ref), ref);
    };
    walkthrough.preProvision.forEach(apply);
    for (const screen of walkthrough.screens) {
      for (const ref of screen.teardown || []) live.delete(instanceKey(ref));
      (screen.setup || []).forEach(apply);
    }

    // Features can share a resource (e.g. a canary reusing routing-basic's route), so a delete
    // already rendered for one is dropped from the next.
    const deleted = new Set();
    const sections = [];
    for (const ref of [...live.values()].reverse()) {
      const commands = (await renderFeatureCleanup(ref.name, ref.config || {}, projectRoot))
        .split('\n')
        .filter(
          line => !line.startsWith('kubectl delete ') || (!deleted.has(line) && deleted.add(line)),
        )
        .join('\n')
        .replace(/```bash\n```\n?/g, '')
        .trim();
      if (commands) sections.push(commands);
    }
    return sections.join('\n\n');
  }

  /**
   * Credentials this walkthrough's rendered content references: the sidecar `envVarsFor` and
   * `envVars()` of every `preProvision` and screen `setup` feature, plus the GitOps variables when
   * a step pushes to the GitOps repo (not deduped - the caller merges).
   * @param {string} walkthroughName - Walkthrough metadata.name
   * @param {string} [projectRoot=process.cwd()]
   * @returns {Promise<Array<{name: string, required: boolean, description: string}>>}
   */
  static async envVarsFor(walkthroughName, projectRoot = process.cwd()) {
    const vars = [];
    for (const feature of await this.featureRefs(walkthroughName, projectRoot)) {
      vars.push(...(await featureEnvVarsFor(feature.name, feature.config, projectRoot)));
    }
    // A git-push step pushes to the GitOps repo, whichever features the walkthrough sets up.
    const walkthrough = await this._find(walkthroughName, projectRoot);
    if (walkthrough.screens.some(s => (s.steps || []).some(step => step.kind === 'git-push'))) {
      vars.push(...GitOpsRepo.envVars());
    }
    return vars;
  }

  /**
   * Non-secret export values this walkthrough's rendered content contributes: the sidecar
   * `envExportsFor` of every `preProvision` and screen `setup` feature (not deduped).
   * @param {string} walkthroughName - Walkthrough metadata.name
   * @param {string} [projectRoot=process.cwd()]
   * @returns {Promise<Array<{key: string, value: string, group: string}>>}
   */
  static async envExportsFor(walkthroughName, projectRoot = process.cwd()) {
    const exports = [];
    for (const feature of await this.featureRefs(walkthroughName, projectRoot)) {
      exports.push(...(await featureEnvExportsFor(feature.name, feature.config, projectRoot)));
    }
    return exports;
  }

  /**
   * Every feature this walkthrough renders (`preProvision`, then each screen's `setup`), with the
   * config it renders with.
   * @param {string} walkthroughName - Walkthrough metadata.name
   * @param {string} [projectRoot=process.cwd()]
   * @returns {Promise<Array<{name: string, config: object}>>}
   */
  static async featureRefs(walkthroughName, projectRoot = process.cwd()) {
    const walkthrough = await this._find(walkthroughName, projectRoot);
    return [
      ...walkthrough.preProvision,
      ...walkthrough.screens.flatMap(screen => screen.setup || []),
    ].map(ref => ({
      name: ref.name,
      config: ref.config || {},
    }));
  }

  /** @throws {Error} if no walkthrough named `walkthroughName` is found under `projectRoot` */
  static async _find(walkthroughName, projectRoot) {
    const found = (await WalkthroughManager.list(projectRoot)).find(
      w => w.name === walkthroughName,
    );
    if (!found) throw new Error(`Walkthrough '${walkthroughName}' not found`);
    return this._load(found.file);
  }

  /**
   * Loads a Walkthrough document the same way `WalkthroughManager.load` does, except templates
   * resolve against a genericized Environment (`EnvironmentManager.genericizeForRunbook`) rather
   * than the real one - the only difference from `WalkthroughManager.load`'s own internals - so
   * SE-private domains/images never appear literally in generated output.
   * @returns {Promise<object>} the resolved walkthrough spec, with `screens`/`credentials`/`preProvision` always present
   */
  static async _load(walkthroughFile) {
    const content = await readFile(walkthroughFile, 'utf8');
    const raw = yaml.load(content);
    let walkthrough = WalkthroughSchema.normalize(raw, walkthroughFile);

    let mapping = [];
    if (walkthrough.environment) {
      const environment = await EnvironmentManager.load(walkthrough.environment);
      const { genericized, mapping: environmentMapping } =
        EnvironmentManager.genericizeForRunbook(environment);
      mapping = environmentMapping;
      walkthrough = EnvironmentManager.resolveAllTemplates(walkthrough, genericized, null);
    }

    return {
      ...walkthrough,
      screens: walkthrough.screens || [],
      credentials: walkthrough.credentials || {},
      preProvision: walkthrough.preProvision || [],
      description: WalkthroughSchema.getDescription(raw),
      environmentMapping: mapping,
    };
  }
}
