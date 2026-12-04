import { Logger, KubernetesHelper, SpinnerLogger } from './common.js';
import yaml from 'js-yaml';
import { readFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');
const DEFAULT_NAMESPACE = process.env.KGATEWAY_NAMESPACE || 'kgateway-system';
const DEFAULT_GATEWAY_NAME = 'kgw-gateway';

// Base class for all features (demo-authoring units) and addons (platform-install
// units) alike - the distinction between the two is purely which config layer
// references them (Profile.spec.addons[] vs a later usecase's steps[].features[]),
// not a structural difference in code.
export class Feature {
  static DEPRECATED = null;
  static REQUIRES_GATEWAY = false;

  /** @param {string} name - feature identifier, used for namespacing and logging */
  constructor(name, config = {}) {
    this.name = name;
    this.config = config;
    this.namespace = config.namespace || DEFAULT_NAMESPACE;
    this.spinner = null;
    this.dryRun = !!config.dryRun;
    // Set by walkthrough/usecase cleanup when the user passes --force - a feature's own
    // cleanupTargets()/cleanup() reads this to decide whether to remove resources that are
    // costly/slow to re-provision (e.g. a real ACME-issued Certificate) and are otherwise
    // left in place so a re-deploy can reuse them.
    this.force = !!config.force;
    this._dryRunYaml = this.dryRun ? [] : undefined;
    this.accessHint = null;
  }

  /** Attaches the SpinnerLogger used for status output during deploy/cleanup. */
  setSpinner(spinner) {
    this.spinner = spinner;
  }

  /**
   * Lets one feature instance embed another so nested YAML lands in the
   * parent's dry-run collector instead of a separate array FeatureManager
   * never sees.
   */
  adoptParentContext(parent) {
    this.dryRun = parent.dryRun;
    this._dryRunYaml = parent._dryRunYaml;
  }

  /** Logs a message, routing through the active spinner (if any) or suppressing it entirely during a dry run. */
  log(message, level = 'info') {
    if (this.dryRun) return;
    if (level === 'debug') {
      Logger.debug(message);
      return;
    }
    if (this.spinner && this.spinner.isSpinning) {
      if (level !== 'info' && level !== 'success') {
        this.spinner.logWhileSpinning(message, level);
      }
    } else {
      Logger[level](message);
    }
  }

  /** Subclasses must override to deploy the feature's resources. */
  async deploy() {
    throw new Error(`deploy() must be implemented by ${this.constructor.name}`);
  }

  /** Subclasses must override to remove the feature's resources. */
  async cleanup() {
    throw new Error(`cleanup() must be implemented by ${this.constructor.name}`);
  }

  /** Subclasses may override to validate `this.config` before deploy; defaults to always valid. */
  validate() {
    return true;
  }

  /**
   * Environment variables this feature reads, so the runbook can list them without deploying.
   * Subclasses that read `process.env` must override; keep it in step with `validate()`.
   * @returns {Array<{name: string, required: boolean, description: string}>}
   */
  envVars() {
    return [];
  }

  /** Applies a resource object to the cluster (or collects its YAML, in dry-run mode). */
  async applyResource(resource) {
    const yamlContent = yaml.dump(resource, { lineWidth: -1, indent: 2 });
    if (this.dryRun && this._dryRunYaml) {
      this._dryRunYaml.push(yamlContent);
      return;
    }
    await KubernetesHelper.applyYaml(yamlContent, this.spinner);
  }

  /**
   * Renders a resource's YAML for dry-run display only - never applies it live. For resources
   * this feature references but doesn't own the lifecycle of (e.g. the parent Gateway an
   * HTTPRoute attaches to), so they still show up as context without risking a live re-apply
   * of a spec this feature didn't build from the resource's actual source of truth.
   */
  renderResource(resource) {
    if (this.dryRun && this._dryRunYaml) {
      this._dryRunYaml.push(yaml.dump(resource, { lineWidth: -1, indent: 2 }));
    }
  }

  /** Deletes a resource by kind/name, ignoring not-found and other errors (best-effort cleanup). */
  async deleteResource(kind, name, namespace = this.namespace) {
    if (this.dryRun) return;
    try {
      await KubernetesHelper.kubectl([
        'delete',
        kind,
        name,
        '-n',
        namespace,
        '--ignore-not-found=true',
      ]);
    } catch {
      // Silently ignore deletion errors during cleanup
    }
  }

  /**
   * Deletes, in order, every resource a subclass's `cleanupTargets()` lists. A feature whose
   * cleanup is only deletes implements `cleanupTargets()` and calls this from `cleanup()`, so the
   * runbook can render the identical delete commands (see `FeatureManager.cleanupTargets`).
   */
  async deleteCleanupTargets() {
    for (const { kind, name, namespace } of this.cleanupTargets()) {
      await this.deleteResource(kind, name, namespace);
    }
  }

  /** Deletes resources by kind and label selector, ignoring not-found and other errors (best-effort cleanup). */
  async deleteByLabel(kind, labels, namespace = this.namespace) {
    if (this.dryRun) return;
    const selector = Object.entries(labels)
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    try {
      await KubernetesHelper.kubectl([
        'delete',
        kind,
        '-l',
        selector,
        '-n',
        namespace,
        '--ignore-not-found=true',
      ]);
    } catch {
      // Silently ignore deletion errors during cleanup
    }
  }

  /**
   * Loads a YAML manifest from this feature's `config/` directory, retargets its namespace,
   * applies any overrides, and applies it to the cluster.
   * @throws {Error} wrapping any read/parse/apply failure
   */
  async applyYamlFile(filename, overrides = {}) {
    const featurePath =
      typeof this.getFeaturePath === 'function' ? this.getFeaturePath() : this.name;
    const configPath = join(PROJECT_ROOT, 'features', featurePath, 'config', filename);

    try {
      const content = await readFile(configPath, 'utf8');
      let resource = yaml.load(content);

      if (resource.metadata && resource.metadata.namespace !== this.namespace) {
        resource.metadata.namespace = this.namespace;
      }

      if (Object.keys(overrides).length > 0) {
        resource = this.deepMerge(resource, overrides);
      }

      await this.applyResource(resource);
    } catch (error) {
      throw new Error(`Failed to apply YAML file ${filename}: ${error.message}`, { cause: error });
    }
  }

  /**
   * Recursively merges source into target. A value of undefined in source removes that key
   * from the result, which is how a feature "unsets" a templated default rather than merging over it.
   */
  deepMerge(target, source) {
    const output = { ...target };

    for (const key in source) {
      if (source[key] === undefined) {
        delete output[key];
      } else if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
        output[key] = this.deepMerge(target[key] || {}, source[key]);
      } else {
        output[key] = source[key];
      }
    }

    return output;
  }
}

/** Registry and lifecycle driver for Feature subclasses: register, deploy and clean them up by name. */
export class FeatureManager {
  static features = new Map();
  static defaultNamespace = DEFAULT_NAMESPACE;
  static gatewayRef = null;

  /** Registers a Feature subclass under a name so it can later be deployed/cleaned up by that name. */
  static register(name, featureClass) {
    this.features.set(name, featureClass);
  }

  /** Sets the namespace used for features that don't specify their own. */
  static setDefaultNamespace(namespace) {
    this.defaultNamespace = namespace;
  }

  /** @returns {string} the namespace used for features that don't specify their own */
  static getDefaultNamespace() {
    return this.defaultNamespace;
  }

  /** Sets the Gateway name/namespace that gateway-dependent features should target, merging with any existing ref. */
  static setGatewayRef(ref = {}) {
    const current = this.getGatewayRef();
    this.gatewayRef = {
      name: ref.name ?? current.name,
      namespace: ref.namespace ?? current.namespace,
    };
  }

  /** @returns {{name: string, namespace: string}} the configured Gateway ref, or a default one if unset */
  static getGatewayRef() {
    if (this.gatewayRef) return { ...this.gatewayRef };
    return { name: DEFAULT_GATEWAY_NAME, namespace: this.defaultNamespace };
  }

  /** @returns {boolean} whether a feature is registered under this name */
  static has(name) {
    return this.features.has(name);
  }

  /** @returns {boolean} whether the named feature declares REQUIRES_GATEWAY */
  static requiresGateway(name) {
    const FeatureClass = this.features.get(name);
    return FeatureClass ? !!FeatureClass.REQUIRES_GATEWAY : false;
  }

  /**
   * Instantiates and deploys a registered feature, managing its spinner and namespace creation.
   * @param {object} [options] - `dryRun` collects generated YAML instead of applying it; `spinner` reuses an external SpinnerLogger
   * @throws {Error} if the feature isn't registered, fails validation, or fails to deploy
   * @returns {Promise<string[]|?string>} collected YAML strings in dry-run mode, otherwise the feature's access hint (or null)
   */
  static async deploy(name, config = {}, options = {}) {
    const { dryRun = false, spinner: externalSpinner = null } = options;
    const FeatureClass = this.features.get(name);

    if (!FeatureClass) {
      throw new Error(`Feature '${name}' is not registered`);
    }

    if (FeatureClass.DEPRECATED) {
      const { replacedBy, reason } = FeatureClass.DEPRECATED;
      Logger.warn(`Feature '${name}' is deprecated: ${reason} Use '${replacedBy}' instead.`);
    }

    const finalConfig = { namespace: this.defaultNamespace, ...config };
    if (dryRun) finalConfig.dryRun = true;

    const feature = new FeatureClass(name, finalConfig);
    const ownSpinner = externalSpinner == null;
    const spinner = ownSpinner ? new SpinnerLogger() : externalSpinner;

    try {
      if (!dryRun && !feature.validate()) {
        throw new Error(`Invalid configuration for feature '${name}'`);
      }

      if (dryRun) {
        await feature.deploy();
        return feature._dryRunYaml || [];
      }

      const namespaceMsg =
        feature.namespace !== this.defaultNamespace ? ` (namespace: ${feature.namespace})` : '';
      const deployMsg = `Deploying: ${name}${namespaceMsg}...`;
      if (ownSpinner) {
        spinner.start(deployMsg);
      } else {
        spinner.setText(deployMsg);
      }

      feature.setSpinner(spinner);
      await KubernetesHelper.ensureNamespace(feature.namespace, spinner);
      await feature.deploy();

      if (ownSpinner) {
        spinner.succeed(`Feature '${name}' deployed successfully`);
        if (feature.accessHint) Logger.info(feature.accessHint);
      }

      return feature.accessHint || null;
    } catch (error) {
      if (ownSpinner) spinner.fail(`Failed to deploy feature '${name}'`);
      throw error;
    }
  }

  /**
   * The environment variables a registered feature declares via `envVars()`.
   * @returns {Array<{name: string, required: boolean, description: string}>} empty when the
   *   feature isn't registered or reads none
   */
  static envVars(name, config = {}) {
    const FeatureClass = this.features.get(name);
    if (!FeatureClass) return [];
    return new FeatureClass(name, { namespace: this.defaultNamespace, ...config }).envVars();
  }

  /**
   * The resources a registered feature's `cleanup()` deletes, in order, without deleting anything.
   * @returns {?Array<{kind: string, name: string, namespace: string}>} null when the feature isn't
   *   registered or doesn't declare its cleanup as a target list
   */
  static cleanupTargets(name, config = {}) {
    const FeatureClass = this.features.get(name);
    if (!FeatureClass?.prototype.cleanupTargets) return null;
    return new FeatureClass(name, { namespace: this.defaultNamespace, ...config }).cleanupTargets();
  }

  /**
   * Instantiates and cleans up a registered feature; logs and returns rather than throwing if unregistered.
   * @throws {Error} if the feature's cleanup() rejects
   */
  static async cleanup(name, config = {}) {
    const FeatureClass = this.features.get(name);

    if (!FeatureClass) {
      Logger.warn(`Feature '${name}' is not registered, skipping cleanup`);
      return;
    }

    const { spinner: externalSpinner, ...restConfig } = config;
    const finalConfig = { namespace: this.defaultNamespace, ...restConfig };

    const feature = new FeatureClass(name, finalConfig);
    const spinner = externalSpinner || new SpinnerLogger();
    const ownSpinner = !externalSpinner;

    try {
      const namespaceMsg =
        feature.namespace !== this.defaultNamespace ? ` (namespace: ${feature.namespace})` : '';

      if (ownSpinner) spinner.start(`Cleaning up feature: ${name}${namespaceMsg}...`);

      feature.setSpinner(spinner);
      await feature.cleanup();

      if (ownSpinner) spinner.succeed(`Feature '${name}' cleaned up successfully`);
    } catch (error) {
      if (ownSpinner) spinner.fail(`Failed to clean up feature '${name}'`);
      throw error;
    }
  }
}
