import { Logger } from '../common.js';

/** Abstract base class for cloud provisioner runners; subclasses implement `provision()`/`destroy()`. */
export class BaseProvisionerRunner {
  /**
   * @param {string} profileName - infra profile name
   * @param {object[]} clusters - synthetic cluster configs to provision
   * @param {object} [options] - outputDir, kubeconfigDir, autoApprove, dnsConfig
   * @throws {Error} if instantiated directly rather than through a subclass
   */
  constructor(profileName, clusters, options = {}) {
    this.profileName = profileName;
    this.clusters = clusters;
    this.outputDir = options.outputDir;
    this.kubeconfigDir = options.kubeconfigDir;
    this.autoApprove = options.autoApprove || false;
    this.dnsConfig = options.dnsConfig || null;

    if (new.target === BaseProvisionerRunner) {
      throw new Error(
        'BaseProvisionerRunner is an abstract class and cannot be instantiated directly',
      );
    }
  }

  /** Subclasses must override with their provisioner type identifier (e.g. 'terraform-cloud'). */
  static get type() {
    throw new Error('Subclass must implement static type getter');
  }

  /** Subclasses must override to provision the configured clusters. */
  async provision() {
    throw new Error('Subclass must implement provision()');
  }

  /** Subclasses must override to tear down the configured clusters. */
  async destroy() {
    throw new Error('Subclass must implement destroy()');
  }

  /** @returns {?object} the cluster config matching clusterName, or null */
  getClusterConfig(clusterName) {
    return this.clusters.find(c => c.name === clusterName) || null;
  }

  /** @returns {string[]} names of all clusters this runner manages */
  getClusterNames() {
    return this.clusters.map(c => c.name);
  }

  /** Logs an info message prefixed with this runner's type. */
  logInfo(message) {
    Logger.info(`[${this.constructor.type}] ${message}`);
  }

  /** Logs a debug message prefixed with this runner's type. */
  logDebug(message) {
    Logger.debug(`[${this.constructor.type}] ${message}`);
  }

  /** Logs a warning message prefixed with this runner's type. */
  logWarn(message) {
    Logger.warn(`[${this.constructor.type}] ${message}`);
  }

  /** Logs an error message prefixed with this runner's type. */
  logError(message) {
    Logger.error(`[${this.constructor.type}] ${message}`);
  }
}
