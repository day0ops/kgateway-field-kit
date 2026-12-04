import { readFile, writeFile, mkdir, readdir } from 'fs/promises';
import { join, dirname, relative } from 'path';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';
import yaml from 'js-yaml';
import { KubernetesHelper, Logger } from './common.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');

function resolveOutputBase() {
  return process.env.KGW_FK_OUTPUT_BASE || join(PROJECT_ROOT, '._output', 'infra');
}

/** Reads, writes and queries per-infra-profile provisioning state (state.yaml) under the output directory. */
export class InfraStateManager {
  static PROJECT_ROOT = PROJECT_ROOT;

  /** Base directory for all infra output (state, kubeconfigs, env files), overridable via KGW_FK_OUTPUT_BASE. */
  static get INFRA_OUTPUT_BASE() {
    return resolveOutputBase();
  }

  /** Renders an absolute path relative to the project root for display, leaving other paths untouched. */
  static formatProjectPath(filePath) {
    if (!filePath) return filePath;
    if (filePath === PROJECT_ROOT || filePath.startsWith(`${PROJECT_ROOT}/`)) {
      return relative(PROJECT_ROOT, filePath) || '.';
    }
    return filePath;
  }

  /** @returns {string} the output directory for an infra profile's generated artifacts */
  static getOutputDir(infraName) {
    return join(this.INFRA_OUTPUT_BASE, infraName);
  }

  /** @returns {string} path to an infra profile's state.yaml */
  static getStatePath(infraName) {
    return join(this.INFRA_OUTPUT_BASE, infraName, 'state.yaml');
  }

  /** @returns {string} path to an infra profile's kubeconfig directory */
  static getKubeconfigDir(infraName) {
    return join(this.INFRA_OUTPUT_BASE, infraName, 'kubeconfig');
  }

  /** @returns {string} path to an infra profile's generated env.sh */
  static getEnvShPath(infraName) {
    return join(this.INFRA_OUTPUT_BASE, infraName, 'env.sh');
  }

  /** @returns {Promise<?object>} the parsed state, or null if none exists yet */
  static async load(infraName) {
    const statePath = this.getStatePath(infraName);
    try {
      const content = await readFile(statePath, 'utf8');
      return yaml.load(content);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error(`Failed to load infra state for '${infraName}': ${error.message}`, {
        cause: error,
      });
    }
  }

  /** Persists state to disk as YAML, creating the output directory and stamping `metadata.updatedAt`. */
  static async save(infraName, state) {
    const outputDir = this.getOutputDir(infraName);
    const statePath = this.getStatePath(infraName);

    if (!existsSync(outputDir)) {
      await mkdir(outputDir, { recursive: true });
    }

    if (!state.metadata) state.metadata = {};
    state.metadata.updatedAt = new Date().toISOString();

    const content = yaml.dump(state, { lineWidth: -1, quotingType: '"', forceQuotes: false });
    await writeFile(statePath, content, 'utf8');
  }

  /** @returns {object} a fresh InfraState document with phase 'pending' */
  static createEmptyState(infraName, provider) {
    return {
      apiVersion: 'kgateway.demo/v1',
      kind: 'InfraState',
      metadata: { name: infraName, provider, updatedAt: new Date().toISOString() },
      status: { phase: 'pending', provisioned: false, clusters: [] },
    };
  }

  /** Marks state as 'provisioning', resetting any prior error, and saves it. */
  static async setProvisioning(infraName, provider, clusters) {
    let state = await this.load(infraName);
    if (!state) state = this.createEmptyState(infraName, provider);

    state.metadata.provider = provider;
    state.status.phase = 'provisioning';
    state.status.provisioned = false;
    state.status.startedAt = new Date().toISOString();
    state.status.clusters = clusters.map(cluster => ({ name: cluster.name, provisioned: false }));
    delete state.status.error;
    delete state.status.failedAt;

    await this.save(infraName, state);
    return state;
  }

  /**
   * Marks state as 'failed' and records the error.
   * @returns {Promise<?object>} the updated state, or null if no state exists yet
   */
  static async setFailed(infraName, error, terraformStateExists = false) {
    const state = await this.load(infraName);
    if (!state) return null;

    state.status.phase = 'failed';
    state.status.provisioned = false;
    state.status.error = error.message || String(error);
    state.status.terraformStateExists = terraformStateExists;
    state.status.failedAt = new Date().toISOString();

    await this.save(infraName, state);
    return state;
  }

  /** Marks state as 'provisioned', recording per-cluster connection info and DNS details, and saves it. */
  static async setProvisioned(infraName, provider, clusters, dns = null) {
    let state = await this.load(infraName);
    if (!state) state = this.createEmptyState(infraName, provider);

    state.status.phase = 'provisioned';
    state.status.provisioned = true;
    state.status.provisionedAt = new Date().toISOString();
    state.status.clusters = clusters.map(cluster => ({
      name: cluster.name,
      context: cluster.context,
      cluster: cluster.cluster || null,
      kubeconfig: cluster.kubeconfig || null,
      provisioned: true,
      ...(cluster.iam ? { iam: cluster.iam } : {}),
      ...(cluster.network ? { network: cluster.network } : {}),
    }));

    delete state.status.error;
    delete state.status.failedAt;
    delete state.status.terraformStateExists;

    if (dns) {
      state.status.dns = {
        enabled: true,
        zoneId: dns.zoneId || null,
        zoneName: dns.zoneName || null,
        nameservers: dns.nameservers || [],
      };
    }

    await this.save(infraName, state);
    return state;
  }

  /** Resets state to an empty, 'destroyed' document. */
  static async clear(infraName) {
    const state = this.createEmptyState(infraName, null);
    state.status.phase = 'destroyed';
    await this.save(infraName, state);
  }

  /** Marks state as 'destroying'. */
  static async setDestroying(infraName) {
    const state = await this.load(infraName);
    if (!state) return null;
    state.status.phase = 'destroying';
    await this.save(infraName, state);
    return state;
  }

  /** @returns {boolean} whether a terraform.tfstate file exists for this infra profile */
  static hasTerraformState(infraName) {
    const tfStatePath = join(this.getOutputDir(infraName), 'terraform.tfstate');
    return existsSync(tfStatePath);
  }

  /** @returns {boolean} whether this state implies leftover cloud resources that should be destroyed */
  static needsCleanup(state) {
    if (!state) return false;
    if (state.status?.provisioned) return true;
    if (state.status?.phase === 'failed' && state.status?.terraformStateExists) return true;
    if (state.status?.phase === 'provisioning') return true;
    return false;
  }

  /** @returns {?string} the kubectl context recorded for the named cluster, or null */
  static resolveContextForCluster(state, clusterName) {
    if (!state?.status?.clusters) return null;
    const cluster = state.status.clusters.find(c => c.name === clusterName);
    return cluster?.context || null;
  }

  /** @returns {Array<{name: string, context: string, kubeconfig: ?string}>} clusters that have a recorded kubectl context */
  static getAllContexts(state) {
    if (!state?.status?.clusters) return [];
    return state.status.clusters
      .filter(c => c.context)
      .map(c => ({ name: c.name, context: c.context, kubeconfig: c.kubeconfig }));
  }

  /** Merges this infra profile's kubeconfigs into the process KUBECONFIG and sets the default kubectl context. */
  static async applyKubeContext(resolvedInfra, infraState = null) {
    const state = infraState ?? (await this.load(resolvedInfra));
    if (!state?.status?.provisioned) return;

    const contexts = this.getAllContexts(state);
    const kubeconfigs = contexts.map(c => c.kubeconfig).filter(Boolean);
    if (kubeconfigs.length > 0) {
      const existing = process.env.KUBECONFIG || '';
      const merged = [...new Set([...existing.split(':').filter(Boolean), ...kubeconfigs])].join(
        ':',
      );
      process.env.KUBECONFIG = merged;
    }
    if (contexts.length > 0 && contexts[0].context) {
      KubernetesHelper.setDefaultContext(contexts[0].context);
      Logger.info(`Using kubectl context: ${contexts[0].context}`);
    }
  }

  /** @returns {boolean} whether any cluster in this state was provisioned with the given kubectl context */
  static profileMatchesKubeContext(state, kubeContext) {
    if (!kubeContext || !state?.status?.clusters) return false;
    return state.status.clusters.some(c => c.context === kubeContext);
  }

  /** @returns {Promise<?string>} the active kubectl context name, or null if none/unavailable */
  static async getCurrentKubeContext() {
    try {
      const result = await KubernetesHelper.kubectl(['config', 'current-context'], {
        ignoreError: true,
      });
      return result.stdout?.trim() || null;
    } catch {
      return null;
    }
  }

  /** @returns {Promise<object[]>} infra profiles whose saved state matches the given kubectl context */
  static async findProfilesForKubeContext(kubeContext, { provisionedOnly = false } = {}) {
    if (!kubeContext) return [];

    const profiles = await this.listInfraProfiles();
    const matches = [];

    for (const profile of profiles) {
      if (provisionedOnly && !profile.provisioned) continue;
      const state = await this.load(profile.name);
      if (this.profileMatchesKubeContext(state, kubeContext)) matches.push(profile);
    }

    return matches;
  }

  /** @returns {Promise<{kubeContext: ?string, matches: object[]}>} the active kubectl context and profiles matching it */
  static async matchProfilesByKubeContext({ provisionedOnly = false } = {}) {
    const kubeContext = await this.getCurrentKubeContext();
    if (!kubeContext) return { kubeContext: null, matches: [] };

    const matches = await this.findProfilesForKubeContext(kubeContext, { provisionedOnly });
    return { kubeContext, matches };
  }

  /**
   * Resolves a single infra profile for install/env commands.
   * Order: explicit name > kubectl context match > sole provisioned profile.
   * @returns {Promise<?string>} the resolved infra name, or null if ambiguous/not found
   */
  static async resolveInfraName(explicitProfile) {
    if (explicitProfile) return explicitProfile;

    const { kubeContext, matches } = await this.matchProfilesByKubeContext({
      provisionedOnly: true,
    });
    if (matches.length === 1) {
      Logger.info(`Auto-detected infra '${matches[0].name}' from kubectl context: ${kubeContext}`);
      return matches[0].name;
    }

    const provisioned = (await this.listInfraProfiles()).filter(p => p.provisioned);
    if (provisioned.length === 1) {
      Logger.info(`Auto-detected provisioned infra: ${provisioned[0].name}`);
      return provisioned[0].name;
    }

    return null;
  }

  /**
   * Resolves infra profile(s) for status display, preferring the active kubectl context.
   * @returns {Promise<{targets: string[], kubeContext: ?string, matchedByContext: boolean}>}
   */
  static async resolveInfraStatusTargets(explicitProfile) {
    const kubeContext = await this.getCurrentKubeContext();

    if (explicitProfile) {
      return { targets: [explicitProfile], kubeContext, matchedByContext: false };
    }

    if (kubeContext) {
      let matches = await this.findProfilesForKubeContext(kubeContext, { provisionedOnly: true });
      if (matches.length === 0) {
        matches = await this.findProfilesForKubeContext(kubeContext, { provisionedOnly: false });
      }

      if (matches.length === 1) {
        Logger.info(`Matched infra '${matches[0].name}' from kubectl context: ${kubeContext}`);
        return { targets: [matches[0].name], kubeContext, matchedByContext: true };
      }

      if (matches.length > 1) {
        Logger.warn(
          `kubectl context '${kubeContext}' matches multiple infra profiles: ${matches.map(m => m.name).join(', ')}`,
        );
        return { targets: matches.map(m => m.name), kubeContext, matchedByContext: true };
      }

      Logger.info(`kubectl context '${kubeContext}' does not match any infra state`);
    }

    const withState = await this.listInfraProfiles();
    const provisioned = withState.filter(p => p.provisioned);

    if (provisioned.length === 1) {
      Logger.info(`Auto-detected provisioned infra: ${provisioned[0].name}`);
      return { targets: [provisioned[0].name], kubeContext, matchedByContext: false };
    }

    if (provisioned.length > 1) {
      const hint = kubeContext ? 'switch kubectl context or use -p' : 'use -p';
      Logger.info(`Showing status for ${provisioned.length} provisioned infra profiles (${hint})`);
      return { targets: provisioned.map(p => p.name), kubeContext, matchedByContext: false };
    }

    if (withState.length > 0) {
      Logger.info('No provisioned infra; showing profiles with saved state');
      return { targets: withState.map(p => p.name), kubeContext, matchedByContext: false };
    }

    return { targets: [], kubeContext, matchedByContext: false };
  }

  /** @returns {?object} the DNS status block if DNS is enabled for this state, otherwise null */
  static getDnsState(state) {
    if (!state?.status?.dns?.enabled) return null;
    return state.status.dns;
  }

  /** @returns {Promise<object[]>} summaries of every infra profile with saved state, sorted by name */
  static async listInfraProfiles() {
    const base = this.INFRA_OUTPUT_BASE;
    if (!existsSync(base)) return [];

    const entries = await readdir(base, { withFileTypes: true });
    const profiles = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const statePath = join(base, entry.name, 'state.yaml');
      if (!existsSync(statePath)) continue;

      try {
        const content = await readFile(statePath, 'utf8');
        const state = yaml.load(content);
        const hasTfState = this.hasTerraformState(entry.name);

        profiles.push({
          name: entry.name,
          provider: state.metadata?.provider || 'unknown',
          phase: state.status?.phase || 'unknown',
          provisioned: state.status?.provisioned || false,
          clusterCount: state.status?.clusters?.length || 0,
          updatedAt: state.metadata?.updatedAt || null,
          error: state.status?.error || null,
          terraformStateExists: hasTfState,
          needsCleanup: this.needsCleanup(state) || hasTfState,
        });
      } catch {
        const hasTfState = this.hasTerraformState(entry.name);
        profiles.push({
          name: entry.name,
          provider: 'unknown',
          phase: 'unknown',
          provisioned: false,
          clusterCount: 0,
          updatedAt: null,
          error: null,
          terraformStateExists: hasTfState,
          needsCleanup: hasTfState,
        });
      }
    }

    return profiles.sort((a, b) => a.name.localeCompare(b.name));
  }
}
