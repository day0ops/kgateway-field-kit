// src/lib/infra-manager.js
import { readFile, readdir, mkdir } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';
import yaml from 'js-yaml';
import { Logger } from './common.js';
import { InfraSchema } from './infra-schema.js';
import { InfraStateManager } from './infra-state.js';
import { getProvisionerRunner } from './provisioner-runners/index.js';
import { EnvironmentManager } from './environment.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');

function resolveInfraDir() {
  return process.env.KGW_FK_INFRA_DIR || join(PROJECT_ROOT, 'config', 'infra');
}

/** Orchestrates provisioning, destroying and status reporting for a single infra profile. */
export class InfraManager {
  /** Directory containing InfraProfile YAML files, overridable via KGW_FK_INFRA_DIR. */
  static get INFRA_DIR() {
    return resolveInfraDir();
  }

  /** @param {string} infraName - infra profile name, matching config/infra/<infraName>.yaml */
  constructor(infraName) {
    this.infraName = infraName;
    this.infraProfile = null;
    this.outputDir = InfraStateManager.getOutputDir(infraName);
    this.kubeconfigDir = InfraStateManager.getKubeconfigDir(infraName);
  }

  /**
   * Loads and validates this instance's InfraProfile document, caching the result.
   * @throws {Error} if the profile file is missing or fails schema validation
   */
  async loadInfraProfile() {
    if (this.infraProfile) return this.infraProfile;

    const profilePath = join(InfraManager.INFRA_DIR, `${this.infraName}.yaml`);

    try {
      const content = await readFile(profilePath, 'utf8');
      this.infraProfile = yaml.load(content);
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new Error(`Infra profile '${this.infraName}' not found at ${profilePath}`, {
          cause: error,
        });
      }
      throw error;
    }

    const validation = InfraSchema.validate(this.infraProfile);
    if (!validation.valid) {
      throw new Error(`Infra profile validation failed:\n  - ${validation.errors.join('\n  - ')}`);
    }

    return this.infraProfile;
  }

  /**
   * Checks the requested cluster names against already-provisioned profiles.
   * @throws {Error} if this profile's cluster names changed since it was provisioned, or if
   *   any name collides with a different, already-provisioned profile
   */
  async checkConflicts(clusterNames) {
    const existingProfiles = await InfraStateManager.listInfraProfiles();

    for (const existing of existingProfiles) {
      if (!existing.provisioned) continue;

      const state = await InfraStateManager.load(existing.name);
      const provisionedNames = (state?.status?.clusters || []).map(c => c.name);

      if (existing.name === this.infraName) {
        const added = clusterNames.filter(n => !provisionedNames.includes(n));
        const removed = provisionedNames.filter(n => !clusterNames.includes(n));

        if (added.length > 0 || removed.length > 0) {
          const lines = [
            `Profile '${this.infraName}' is already provisioned with different cluster names.`,
          ];
          if (removed.length > 0) lines.push(`  Existing: ${removed.join(', ')}`);
          if (added.length > 0) lines.push(`  New:      ${added.join(', ')}`);
          lines.push(
            '',
            'Destroy the current deployment first:',
            `  kgwfk base infra cloud destroy -p ${this.infraName}`,
          );
          throw new Error(lines.join('\n'));
        }

        Logger.warn(
          `Profile '${this.infraName}' is already provisioned. Re-provisioning will update existing resources.`,
        );
        continue;
      }

      const conflicts = clusterNames.filter(n => provisionedNames.includes(n));
      if (conflicts.length > 0) {
        const clusterList = conflicts.map(n => `  - ${n}`).join('\n');
        throw new Error(
          `Cluster name conflict with already-provisioned profile '${existing.name}':\n${clusterList}\n\n` +
            `Destroy '${existing.name}' first, or use different cluster names.`,
        );
      }
    }
  }

  /** @returns {Promise<?object>} the Environment document referenced by spec.environment, or null if unset/unloadable */
  async loadEnvironment(infraProfile) {
    const environmentName = InfraSchema.getEnvironment(infraProfile);
    if (!environmentName) return null;

    try {
      return await EnvironmentManager.load(environmentName);
    } catch (error) {
      Logger.warn(`Failed to load environment '${environmentName}': ${error.message}`);
      return null;
    }
  }

  /** @returns {Promise<?object>} the environment's DNS config, or null if none */
  async loadDnsConfig(infraProfile) {
    const environment = await this.loadEnvironment(infraProfile);
    return environment?.spec?.dns || null;
  }

  /** @returns {Promise<?string>} spec.region if set, otherwise the referenced environment's AWS region */
  async loadRegion(infraProfile) {
    const inlineRegion = InfraSchema.getRegion(infraProfile);
    if (inlineRegion) return inlineRegion;

    const environment = await this.loadEnvironment(infraProfile);
    return environment?.spec?.aws?.region || null;
  }

  /**
   * Provisions all clusters defined in this infra profile via the matching provisioner runner.
   * @throws {Error} if a name conflict is detected or provisioning fails
   * @returns {Promise<object[]>} per-cluster connection info
   */
  async provision(options = {}) {
    const { autoApprove = false } = options;
    const infraProfile = await this.loadInfraProfile();

    const provider = InfraSchema.getProvider(infraProfile);
    const clusters = InfraSchema.getAllClusters(infraProfile);
    const settings = InfraSchema.getSettings(infraProfile);
    const region = await this.loadRegion(infraProfile);
    const clusterWord = clusters.length === 1 ? 'cluster' : 'clusters';
    const dnsConfig = await this.loadDnsConfig(infraProfile);

    Logger.info(
      `Provisioning infra profile: ${this.infraName} (${provider}, ${clusters.length} ${clusterWord})`,
    );
    if (dnsConfig) {
      Logger.info(`DNS enabled: ${dnsConfig.childZone}.${dnsConfig.parentZone?.domain}`);
    }

    await this.checkConflicts(clusters.map(c => c.name));

    if (!existsSync(this.outputDir)) await mkdir(this.outputDir, { recursive: true });
    if (!existsSync(this.kubeconfigDir)) await mkdir(this.kubeconfigDir, { recursive: true });

    const syntheticClusters = clusters.map(cluster => ({
      name: cluster.name,
      context: 'auto',
      provisioner: {
        type: provider,
        region: cluster.region || region,
        ...settings,
        ...(cluster.settings || {}),
      },
    }));

    await InfraStateManager.setProvisioning(this.infraName, provider, clusters);

    try {
      const RunnerClass = getProvisionerRunner(provider);
      const runner = new RunnerClass(this.infraName, syntheticClusters, {
        outputDir: this.outputDir,
        kubeconfigDir: this.kubeconfigDir,
        autoApprove,
        dnsConfig,
      });

      const { clusters: clusterResults, dns: dnsOutputs } = await runner.provision();

      await InfraStateManager.setProvisioned(this.infraName, provider, clusterResults, dnsOutputs);

      Logger.success(`Provisioned ${clusters.length} ${provider} ${clusterWord}`);
      if (dnsOutputs?.enabled) {
        Logger.info(`DNS zone created: ${dnsOutputs.zoneName} (${dnsOutputs.zoneId})`);
      }

      Logger.info(
        `To source the environment:\n  source ${InfraStateManager.getEnvShPath(this.infraName)}`,
      );

      return clusterResults;
    } catch (error) {
      const tfStateExists = InfraStateManager.hasTerraformState(this.infraName);
      await InfraStateManager.setFailed(this.infraName, error, tfStateExists);

      if (tfStateExists) {
        Logger.warn(
          `Partial infrastructure may exist. Run 'kgwfk base infra cloud destroy -p ${this.infraName}' to clean up.`,
        );
      }

      throw new Error(`Provisioning failed for '${this.infraName}': ${error.message}`, {
        cause: error,
      });
    }
  }

  /**
   * Tears down this infra profile's provisioned clusters, if any cleanup is needed.
   * @throws {Error} if the destroy operation fails
   */
  async destroy(options = {}) {
    const { autoApprove = false } = options;
    const infraProfile = await this.loadInfraProfile();

    const state = await InfraStateManager.load(this.infraName);
    const tfStateExists = InfraStateManager.hasTerraformState(this.infraName);
    const needsCleanup = InfraStateManager.needsCleanup(state) || tfStateExists;

    if (!needsCleanup) {
      Logger.info(`No provisioned infrastructure found for '${this.infraName}'`);
      return;
    }

    const provider = InfraSchema.getProvider(infraProfile);
    const clusters = InfraSchema.getAllClusters(infraProfile);
    const settings = InfraSchema.getSettings(infraProfile);
    const region = await this.loadRegion(infraProfile);
    const clusterWord = clusters.length === 1 ? 'cluster' : 'clusters';
    const dnsConfig = await this.loadDnsConfig(infraProfile);

    if (state?.status?.phase === 'failed') {
      Logger.info(`Cleaning up failed provisioning for: ${this.infraName}`);
      if (state.status?.error) Logger.debug(`Previous error: ${state.status.error}`);
    } else {
      Logger.info(
        `Destroying infra profile: ${this.infraName} (${provider}, ${clusters.length} ${clusterWord})`,
      );
    }

    const syntheticClusters = clusters.map(cluster => ({
      name: cluster.name,
      context: 'auto',
      provisioner: {
        type: provider,
        region: cluster.region || region,
        ...settings,
        ...(cluster.settings || {}),
      },
    }));

    await InfraStateManager.setDestroying(this.infraName);

    try {
      const RunnerClass = getProvisionerRunner(provider);
      const runner = new RunnerClass(this.infraName, syntheticClusters, {
        outputDir: this.outputDir,
        kubeconfigDir: this.kubeconfigDir,
        autoApprove,
        dnsConfig,
      });

      await runner.destroy();
      await InfraStateManager.clear(this.infraName);

      Logger.success(`Destroyed ${clusters.length} ${provider} ${clusterWord}`);
    } catch (error) {
      const stillHasTfState = InfraStateManager.hasTerraformState(this.infraName);
      await InfraStateManager.setFailed(this.infraName, error, stillHasTfState);
      throw new Error(`Destroy failed for '${this.infraName}': ${error.message}`, { cause: error });
    }
  }

  /**
   * On-demand worker node sleep/wake, independent of the Terraform-managed
   * recurring schedule. See TerraformCloudRunner#nodeSleep.
   */
  async nodeSleep(action, options = {}) {
    const infraProfile = await this.loadInfraProfile();

    const provider = InfraSchema.getProvider(infraProfile);
    const clusters = InfraSchema.getAllClusters(infraProfile);
    const settings = InfraSchema.getSettings(infraProfile);
    const region = await this.loadRegion(infraProfile);

    const syntheticClusters = clusters.map(cluster => ({
      name: cluster.name,
      context: 'auto',
      provisioner: {
        type: provider,
        region: cluster.region || region,
        ...settings,
        ...(cluster.settings || {}),
      },
    }));

    const RunnerClass = getProvisionerRunner(provider);
    const runner = new RunnerClass(this.infraName, syntheticClusters, {
      outputDir: this.outputDir,
      kubeconfigDir: this.kubeconfigDir,
    });

    await runner.nodeSleep(action, options);
  }

  /** @returns {Promise<object>} a combined view of this profile's spec and current provisioning state */
  async status() {
    const infraProfile = await this.loadInfraProfile();
    const state = await InfraStateManager.load(this.infraName);
    const provider = InfraSchema.getProvider(infraProfile);
    const clusters = InfraSchema.getAllClusters(infraProfile);
    const tfStateExists = InfraStateManager.hasTerraformState(this.infraName);

    return {
      name: this.infraName,
      provider,
      defined: clusters.length,
      phase: state?.status?.phase || 'pending',
      provisioned: state?.status?.provisioned || false,
      clusters: state?.status?.clusters || [],
      dns: InfraStateManager.getDnsState(state),
      updatedAt: state?.metadata?.updatedAt || null,
      envShPath: InfraStateManager.getEnvShPath(this.infraName),
      error: state?.status?.error || null,
      terraformStateExists: tfStateExists,
      needsCleanup: InfraStateManager.needsCleanup(state) || tfStateExists,
    };
  }

  /** @returns {Promise<object[]>} summaries of every InfraProfile under INFRA_DIR, with provisioning status */
  static async list() {
    const dir = InfraManager.INFRA_DIR;
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      const profiles = [];

      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.yaml')) continue;

        const name = entry.name.replace('.yaml', '');
        const filePath = join(dir, entry.name);

        try {
          const content = await readFile(filePath, 'utf8');
          const profile = yaml.load(content);
          const state = await InfraStateManager.load(name);
          const tfStateExists = InfraStateManager.hasTerraformState(name);

          profiles.push({
            name,
            description: profile.metadata?.description || '',
            provider: profile.spec?.provider || 'unknown',
            clusterCount: profile.spec?.clusters?.length || 0,
            phase: state?.status?.phase || 'pending',
            provisioned: state?.status?.provisioned || false,
            error: state?.status?.error || null,
            needsCleanup: InfraStateManager.needsCleanup(state) || tfStateExists,
          });
        } catch {
          const tfStateExists = InfraStateManager.hasTerraformState(name);
          profiles.push({
            name,
            description: '',
            provider: 'unknown',
            clusterCount: 0,
            phase: 'unknown',
            provisioned: false,
            error: null,
            needsCleanup: tfStateExists,
          });
        }
      }

      return profiles.sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
}
