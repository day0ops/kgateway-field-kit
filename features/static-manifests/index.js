import { Feature } from '../../src/lib/feature.js';
import { KubernetesHelper } from '../../src/lib/common.js';

/**
 * Generic applier for a set of raw Kubernetes resource objects, plus optional label patches on
 * an already-existing-by-name resource this config doesn't itself create. Covers every workshop
 * lab that's just "apply one or two policy resources targeting an existing route" - buffering,
 * timeouts/retries, global policy attachment, BackendConfigPolicy tuning, rate limiting, WAF -
 * via each screen's own `config.resources`/`config.labelPatches`, rather than a bespoke Feature
 * class per lab.
 */
export class StaticManifestsFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.resources = (config.resources || []).map(resource => ({
      ...resource,
      metadata: { ...resource.metadata, namespace: resource.metadata?.namespace || this.namespace },
    }));
    this.labelPatches = config.labelPatches || [];
  }

  async deploy() {
    for (const resource of this.resources) {
      await this.applyResource(resource);
    }
    for (const patch of this.labelPatches) {
      await this.applyLabelPatch(patch);
    }
  }

  /**
   * Builds the `kubectl label` args one `labelPatches` entry applies - shared by
   * applyLabelPatch's dry-run/live paths and the runbook.js sidecar, so the documented command
   * always matches what's actually run.
   */
  static buildLabelArgs(patch, namespace) {
    const tokens = Object.entries(patch.labels).map(([key, value]) => `${key}=${value}`);
    return ['label', patch.resource, patch.name, '-n', namespace, ...tokens, '--overwrite'];
  }

  /**
   * Applies one `labelPatches` entry as a `kubectl label` against its already-existing-by-name
   * target - live only. In dry-run, rendered as the literal command instead of a fabricated YAML
   * block (there's no "label patch" k8s kind to dump).
   */
  async applyLabelPatch(patch) {
    const args = StaticManifestsFeature.buildLabelArgs(patch, this.namespace);
    if (this.dryRun) {
      if (this._dryRunYaml) this._dryRunYaml.push(`kubectl ${args.join(' ')}`);
      return;
    }
    await KubernetesHelper.kubectl(args);
  }

  /** Every configured resource, in reverse apply order. Label removals are separate (`buildUnlabelArgs`). */
  cleanupTargets() {
    return [...this.resources].reverse().map(resource => ({
      kind: resource.kind,
      name: resource.metadata.name,
      namespace: resource.metadata.namespace,
    }));
  }

  async cleanup() {
    await this.deleteCleanupTargets();
    for (const patch of this.labelPatches) {
      await this.unlabelPatch(patch);
    }
  }

  /**
   * Builds the `kubectl label ... <key>-` args removing exactly the keys one `labelPatches` entry
   * added - shared with the runbook sidecar's cleanup().
   */
  static buildUnlabelArgs(patch, namespace) {
    const tokens = Object.keys(patch.labels).map(key => `${key}-`);
    return ['label', patch.resource, patch.name, '-n', namespace, ...tokens];
  }

  /** Removes exactly the keys this feature's labelPatches added, so a label this screen set doesn't linger on a resource another screen owns. */
  async unlabelPatch(patch) {
    if (this.dryRun) return;
    await KubernetesHelper.kubectl(StaticManifestsFeature.buildUnlabelArgs(patch, this.namespace));
  }
}
