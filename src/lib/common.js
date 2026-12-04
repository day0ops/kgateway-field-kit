import chalk from 'chalk';
import ora from 'ora';
import logSymbols from 'log-symbols';
import { execa } from 'execa';

/** Console logging helpers with consistent color-coded prefixes. */
export class Logger {
  /** Logs an info message with a blue info icon. */
  static info(message) {
    console.log(chalk.blue(logSymbols.info), message);
  }

  /** Logs a success message with a green checkmark. */
  static success(message) {
    console.log(chalk.green(logSymbols.success), message);
  }

  /** Logs a warning message with a yellow warning icon. */
  static warn(message) {
    console.log(chalk.yellow(logSymbols.warning), message);
  }

  /** Logs an error message to stderr with a red error icon. */
  static error(message) {
    console.error(chalk.red(logSymbols.error), message);
  }

  /** Logs a debug message; only prints when DEBUG=true is set in the environment. */
  static debug(message) {
    if (process.env.DEBUG === 'true') {
      console.log(chalk.gray(logSymbols.info), message);
    }
  }
}

// Manages an ora spinner alongside normal log lines without the two clobbering
// each other's terminal output.
export class SpinnerLogger {
  /** @param {string} [initialText] - text shown when the spinner starts */
  constructor(initialText = '') {
    // discardStdin (ora's default) puts stdin into raw mode and swallows all input for the
    // spinner's duration, forwarding only Ctrl+C as a raw SIGINT to the process - this
    // toggles stdin's raw-mode state on every single spinner, which is exactly the kind of
    // churn that can leave stdin in a bad state for a later consumer (e.g. the walkthrough's
    // ink TUI, mounted right after a run of these spinners) to inherit.
    this.spinner = ora({ text: initialText, discardStdin: false });
    this.isSpinning = false;
  }

  /** Starts (or restarts) the spinner with the given text. */
  start(text) {
    this.spinner.text = text;
    this.spinner.start();
    this.isSpinning = true;
    return this;
  }

  /** Stops the spinner if it is currently running, leaving no final message. */
  stop() {
    if (this.isSpinning) {
      this.spinner.stop();
      this.isSpinning = false;
    }
    return this;
  }

  /** Stops the spinner and prints a success line. */
  succeed(message) {
    this.spinner.succeed(message);
    this.isSpinning = false;
    return this;
  }

  /** Stops the spinner and prints a failure line. */
  fail(message) {
    this.spinner.fail(message);
    this.isSpinning = false;
    return this;
  }

  /** Stops the spinner and prints a warning line. */
  warn(message) {
    this.spinner.warn(message);
    this.isSpinning = false;
    return this;
  }

  /** Stops the spinner and prints an info line. */
  info(message) {
    this.spinner.info(message);
    this.isSpinning = false;
    return this;
  }

  /** Updates the spinner's text without changing its running state. */
  setText(text) {
    this.spinner.text = text;
    return this;
  }

  /**
   * Suppresses info-level noise while a spinner is active (the caller's own
   * final success/fail message covers that); success/warn/error/debug still
   * print, temporarily clearing and re-rendering the spinner frame around them.
   */
  logWhileSpinning(message, level = 'info') {
    if (level === 'info') {
      return this;
    }

    if (this.isSpinning) {
      this.spinner.clear();
      this.spinner.frame();
    }

    switch (level) {
      case 'success':
        Logger.success(message);
        break;
      case 'warn':
        Logger.warn(message);
        break;
      case 'error':
        Logger.error(message);
        break;
      case 'debug':
        Logger.debug(message);
        break;
    }

    if (this.isSpinning) {
      this.spinner.render();
    }

    return this;
  }

  /** Clears the spinner frame from the terminal without stopping it. */
  clear() {
    if (this.isSpinning) {
      this.spinner.clear();
    }
    return this;
  }

  /** Re-renders the spinner frame after a clear(). */
  render() {
    if (this.isSpinning) {
      this.spinner.render();
    }
    return this;
  }
}

/** Known error patterns that map to actionable hints. */
const ERROR_HINTS = [
  {
    pattern:
      /Token has expired and refresh failed|executable aws failed with exit code 255|getting credentials: exec:/i,
    hint: 'AWS credentials expired - run: aws sso login',
  },
  {
    pattern: /Unable to locate credentials|NoCredentialProviders|no EC2 IMDS role found/i,
    hint: 'AWS credentials not configured - run: aws configure or aws sso login',
  },
  {
    pattern: /x509: certificate signed by unknown authority/i,
    hint: 'TLS certificate error - cluster CA may not be trusted',
  },
  {
    pattern: /Unable to connect to the server.*dial tcp/i,
    hint: 'Cannot reach Kubernetes API server - check kubeconfig context and VPN',
  },
];

/** Patterns for secret-bearing CLI args that must never reach logs/error output in cleartext. */
const SECRET_PATTERNS = [
  /(licensing\.licenseKey=)[^'"\s]+/gi,
  /(grafana\.adminPassword=)[^'"\s]+/gi,
  /(configs\.secret\.argocdServerAdminPassword=)[^'"\s]+/gi,
  /(--from-literal=api-token=)[^'"\s]+/gi,
  /(x-access-token:)[^@'"\s]+(?=@)/gi,
];

function redactSecrets(text) {
  if (!text) return text;
  let redacted = text;
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, '$1***REDACTED***');
  }
  return redacted;
}

function redactErrorSecrets(error) {
  if (error.message) error.message = redactSecrets(error.message);
  if (error.shortMessage) error.shortMessage = redactSecrets(error.shortMessage);
  if (error.stdout) error.stdout = redactSecrets(error.stdout);
  if (error.stderr) error.stderr = redactSecrets(error.stderr);
  if (error.command) error.command = redactSecrets(error.command);
  if (error.escapedCommand) error.escapedCommand = redactSecrets(error.escapedCommand);
  if (error.stack) error.stack = redactSecrets(error.stack);
  return error;
}

function enrichError(error) {
  const text = [error.message, error.stderr, error.stdout].filter(Boolean).join('\n');
  for (const { pattern, hint } of ERROR_HINTS) {
    if (pattern.test(text)) {
      const enriched = new Error(hint);
      enriched.cause = error;
      return enriched;
    }
  }
  return error;
}

/** Runs external commands via execa, redacting secrets and enriching known error patterns with actionable hints. */
export class CommandRunner {
  /**
   * Runs a command, logging it (redacted) when `options.verbose` is set.
   * @param {object} [options] - execa options; `ignoreError` returns the error instead of throwing
   * @returns {Promise<object>} the execa result
   */
  static async run(command, args = [], options = {}) {
    const { verbose = false, cwd = process.cwd() } = options;

    if (verbose) {
      Logger.debug(`Running: ${redactSecrets(`${command} ${args.join(' ')}`)}`);
    }

    try {
      const result = await execa(command, args, { cwd, ...options });
      return result;
    } catch (error) {
      redactErrorSecrets(error);
      if (!options.ignoreError) {
        throw enrichError(error);
      }
      return error;
    }
  }

  /** Runs a shell command string via `bash -c`. */
  static async exec(command, options = {}) {
    return this.run('bash', ['-c', command], options);
  }
}

/** Wraps kubectl/helm invocations, applying an optional default context to every call. */
export class KubernetesHelper {
  static _defaultContext = null;

  /** Sets the kubectl/helm context used by subsequent calls (falsy clears it). */
  static setDefaultContext(context) {
    this._defaultContext = context || null;
  }

  /** @returns {?string} the currently configured default kubectl context, or null */
  static getDefaultContext() {
    return this._defaultContext;
  }

  /** Runs kubectl with the given args, prefixed with `--context` if a default context is set. */
  static async kubectl(args, options = {}) {
    const ctxArgs = this._defaultContext ? [`--context=${this._defaultContext}`] : [];
    return CommandRunner.run('kubectl', [...ctxArgs, ...args], options);
  }

  /**
   * Starts `kubectl port-forward <target> <port>:<port>` and resolves once it is forwarding.
   * @param {string} namespace
   * @param {string} target - e.g. `deployment/my-gateway`
   * @param {number} port - forwarded to the same local port
   * @param {number} [timeoutSeconds]
   * @returns {Promise<{close: function(): void}>} call `close()` to stop forwarding
   * @throws {Error} if kubectl exits, or isn't forwarding within `timeoutSeconds`
   */
  static async portForward(namespace, target, port, timeoutSeconds = 15) {
    const ctxArgs = this._defaultContext ? [`--context=${this._defaultContext}`] : [];
    const child = execa(
      'kubectl',
      [...ctxArgs, 'port-forward', target, '-n', namespace, `${port}:${port}`],
      { reject: false },
    );
    let stderr = '';
    child.stderr.on('data', chunk => (stderr += chunk));
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(new Error(`kubectl port-forward ${target} not ready after ${timeoutSeconds}s`)),
          timeoutSeconds * 1000,
        );
        child.stdout.on('data', chunk => {
          if (String(chunk).includes('Forwarding from')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.on('close', () => {
          clearTimeout(timer);
          reject(
            new Error(`kubectl port-forward ${target} exited: ${stderr.trim() || 'no output'}`),
          );
        });
      });
    } catch (error) {
      child.kill();
      throw error;
    }
    return { close: () => child.kill() };
  }

  /** Runs helm with the given args, prefixed with `--kube-context` if a default context is set. */
  static async helm(args, options = {}) {
    const ctxArgs = this._defaultContext ? [`--kube-context=${this._defaultContext}`] : [];
    return CommandRunner.run('helm', [...ctxArgs, ...args], options);
  }

  /** Creates the namespace if it does not already exist. */
  static async ensureNamespace(namespace, spinner = null) {
    const result = await this.kubectl(['get', 'namespace', namespace], { ignoreError: true });
    const exists = result.exitCode === 0;
    if (exists) {
      if (!spinner) Logger.info(`Namespace ${namespace} already exists`);
      return;
    }
    if (!spinner) Logger.info(`Creating namespace ${namespace}...`);
    await this.kubectl(['create', 'namespace', namespace]);
    if (!spinner) Logger.success(`Namespace ${namespace} created`);
  }

  /**
   * Waits for a deployment to be created and then become available.
   * @param {number} [timeout] - seconds to wait before throwing
   * @throws {Error} if the deployment isn't created or doesn't become ready in time
   */
  static async waitForDeployment(namespace, deploymentName, timeout = 300, externalSpinner = null) {
    const spinner = externalSpinner || new SpinnerLogger();
    const ownSpinner = !externalSpinner;

    const startTime = Date.now();
    const timeoutMs = timeout * 1000;

    if (ownSpinner) spinner.start('Waiting for deployment to be created...');

    while (Date.now() - startTime < timeoutMs) {
      const result = await this.kubectl(['get', 'deployment', deploymentName, '-n', namespace], {
        ignoreError: true,
      });

      if (result.exitCode === 0) break;

      await new Promise(resolve => setTimeout(resolve, 2000));

      if (Date.now() - startTime >= timeoutMs) {
        if (ownSpinner)
          spinner.fail(`Timeout waiting for deployment ${deploymentName} to be created`);
        throw new Error(`Deployment ${deploymentName} was not created within ${timeout}s`);
      }
    }

    if (ownSpinner) spinner.setText('Waiting for deployment to be ready...');

    try {
      const remainingTimeout = Math.max(
        10,
        Math.floor((timeoutMs - (Date.now() - startTime)) / 1000),
      );

      await this.kubectl(
        [
          'wait',
          '--for=condition=available',
          `deployment/${deploymentName}`,
          '-n',
          namespace,
          `--timeout=${remainingTimeout}s`,
        ],
        { spinner },
      );

      if (ownSpinner) spinner.succeed('Deployment is ready');
      return true;
    } catch (error) {
      if (ownSpinner) spinner.fail('Deployment failed to become ready');
      throw error;
    }
  }

  /**
   * Waits for every Deployment in a namespace to finish rolling out - unlike `waitForDeployment`,
   * not scoped to one named Deployment, since a use case's feature set isn't known ahead of time
   * the way a single addon's is. No-ops if the namespace has no Deployments at all.
   *
   * Uses `rollout status` per Deployment rather than a blanket `wait --for=condition=Available`:
   * `condition=Available` stays True throughout a rolling update as long as enough old pods are
   * still Ready, so on a redeploy (changed image/config) it would return immediately while the
   * new ReplicaSet is still coming up - exactly the case this wait exists to catch.
   * @param {string} namespace - namespace to wait in
   * @param {number} [timeout] - seconds to wait per Deployment before throwing
   * @param {?SpinnerLogger} [externalSpinner] - reuses an external spinner instead of creating one
   * @throws {Error} if any Deployment doesn't finish rolling out in time
   */
  static async waitForDeploymentsAvailable(namespace, timeout = 300, externalSpinner = null) {
    const spinner = externalSpinner || new SpinnerLogger();
    const ownSpinner = !externalSpinner;

    const list = await this.kubectl(['get', 'deployment', '-n', namespace, '-o', 'name'], {
      ignoreError: true,
    });
    const deployments = list.stdout.trim().split('\n').filter(Boolean);
    if (deployments.length === 0) return;

    if (ownSpinner) spinner.start(`Waiting for deployments in ${namespace} to become available...`);

    try {
      for (const deployment of deployments) {
        await this.kubectl(
          ['rollout', 'status', deployment, '-n', namespace, `--timeout=${timeout}s`],
          { spinner },
        );
      }
      if (ownSpinner) spinner.succeed(`Deployments in ${namespace} are available`);
    } catch (error) {
      if (ownSpinner) spinner.fail(`Deployments in ${namespace} did not become available`);
      throw error;
    }
  }

  /** Applies a YAML manifest via `kubectl apply --server-side`. */
  static async applyYaml(yamlContent, _spinner = null) {
    await this.kubectl(['apply', '--server-side', '--force-conflicts', '-f', '-'], {
      input: yamlContent,
    });
  }

  /**
   * Polls a Service until its LoadBalancer ingress IP or hostname is available.
   * @returns {Promise<string>} the resolved IP or hostname
   * @throws {Error} if no address appears within the timeout
   */
  static async getLoadBalancerAddress(namespace, serviceName, timeout = 300) {
    const startTime = Date.now();

    while (Date.now() - startTime < timeout * 1000) {
      const result = await this.kubectl(
        [
          'get',
          'svc',
          serviceName,
          '-n',
          namespace,
          '-o',
          'jsonpath={.status.loadBalancer.ingress[0].ip}{.status.loadBalancer.ingress[0].hostname}',
        ],
        { ignoreError: true },
      );

      const address = result.stdout.trim();
      if (address) return address;

      await new Promise(resolve => setTimeout(resolve, 5000));
    }

    throw new Error('Timeout waiting for LoadBalancer address');
  }

  /** Checks whether the Kubernetes API server responds within 10s. */
  static async isClusterAccessible(contextFlag = '') {
    const args = contextFlag
      ? [contextFlag, 'cluster-info', '--request-timeout=10s']
      : ['cluster-info', '--request-timeout=10s'];
    const spinner = new SpinnerLogger().start('Checking cluster accessibility...');
    const result = await this.kubectl(args, { ignoreError: true, timeout: 15000 });
    const accessible = result?.exitCode === 0;
    if (accessible) {
      spinner.stop();
    } else {
      spinner.fail('Cluster is not accessible');
    }
    return accessible;
  }

  /**
   * Idempotently (re-)creates a single-key Secret from a literal value via a
   * dry-run-render-then-apply pipeline (safe to call every deploy; always
   * re-applies, since the underlying value may rotate).
   */
  static async createSecretFromLiteral(namespace, secretName, key, value, spinner = null) {
    const result = await this.kubectl([
      'create',
      'secret',
      'generic',
      secretName,
      `--from-literal=${key}=${value}`,
      '-n',
      namespace,
      '--dry-run=client',
      '-o',
      'yaml',
    ]);
    await this.kubectl(['apply', '-f', '-'], { input: result.stdout, spinner });
  }
}

/**
 * BoxedOutput - renders child-process output inside a Unicode box frame, used
 * by TerraformRunner to visually set terraform's own chatty output apart from
 * the rest of the CLI's logging.
 */
export class BoxedOutput {
  // eslint-disable-next-line no-control-regex
  static ANSI_RE = /\x1b\[[0-9;]*m/g;

  /** @param {string} [title] - heading shown in the box's top border */
  constructor(title = '', { indent = 2, minWidth = 60 } = {}) {
    this.title = title;
    this.indent = indent;
    this.minWidth = minWidth;
    this.lastLineCount = 0;
    this.lastWasProgress = false;
  }

  /** Total box width in columns, derived from the terminal width. */
  get boxWidth() {
    const cols = process.stdout.columns || 80;
    return Math.max(this.minWidth, cols - this.indent * 2);
  }

  /** Usable content width inside the box's side borders. */
  get innerWidth() {
    return this.boxWidth - 4;
  }

  /** Strips ANSI escape codes from a string. */
  static stripAnsi(str) {
    return str.replace(BoxedOutput.ANSI_RE, '');
  }

  /** Length of a string excluding ANSI escape codes. */
  static visibleLength(str) {
    return BoxedOutput.stripAnsi(str).length;
  }

  /** Left padding applied before every box line. */
  pad() {
    return ' '.repeat(this.indent);
  }

  /** Prints the box's top border, including the title if one was set. */
  open() {
    const w = this.boxWidth;
    const border = chalk.gray;
    let top;
    if (this.title) {
      const label = ` ${this.title} `;
      const remaining = Math.max(0, w - 2 - label.length - 1);
      top = border('┌─') + chalk.bold(label) + border('─'.repeat(remaining) + '┐');
    } else {
      top = border('┌' + '─'.repeat(w - 2) + '┐');
    }
    console.log('');
    console.log(this.pad() + top);
  }

  /** Wraps a line of text with the box's side borders, padded to the box width. */
  formatBoxLine(line) {
    const border = chalk.gray;
    const prefix = this.pad() + border('│') + ' ';
    const suffix = ' ' + border('│');
    const maxW = this.innerWidth;
    const visible = BoxedOutput.visibleLength(line);
    const padding = Math.max(0, maxW - visible);
    return prefix + line + ' '.repeat(padding) + suffix;
  }

  /** Writes a single static line inside the box. */
  writeLine(rawLine) {
    process.stdout.write(this.formatBoxLine(rawLine) + '\n');
    this.lastLineCount = 1;
    this.lastWasProgress = false;
  }

  /** Writes a line that overwrites the previous progress line in place, for ticking output. */
  writeProgress(rawLine) {
    const output = this.formatBoxLine(rawLine);
    if (this.lastWasProgress && this.lastLineCount > 0) {
      process.stdout.write(`\x1b[${this.lastLineCount}A\x1b[0J`);
    }
    process.stdout.write(output + '\n');
    this.lastLineCount = 1;
    this.lastWasProgress = true;
  }

  /** Prints the box's bottom border. */
  close() {
    const w = this.boxWidth;
    const border = chalk.gray;
    console.log(this.pad() + border('└' + '─'.repeat(w - 2) + '┘'));
    console.log('');
  }
}

/** Resolves after the given number of milliseconds. */
export function waitFor(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Formats a duration in milliseconds as a human-readable string, e.g. "2m 5s". */
export function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000) % 60;
  const minutes = Math.floor(ms / 60000) % 60;
  const hours = Math.floor(ms / 3600000);
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/**
 * Verifies kubectl, helm and terraform are on PATH, printing a check/cross per dependency.
 * @returns {Promise<boolean>} true if all required dependencies are installed
 */
export async function checkDependencies() {
  const required = ['kubectl', 'helm', 'terraform'];
  const missing = [];

  Logger.info('Checking dependencies...');

  for (const cmd of required) {
    try {
      await CommandRunner.exec(`command -v ${cmd}`);
      console.log(chalk.green('✓'), cmd);
    } catch {
      console.log(chalk.yellow('✗'), cmd, chalk.gray('(missing)'));
      missing.push(cmd);
    }
  }

  if (missing.length > 0) {
    Logger.error(`Missing required dependencies: ${missing.join(', ')}`);
    Logger.info('Please install missing dependencies before continuing.');
    return false;
  }

  Logger.success('All dependencies are installed');
  return true;
}
