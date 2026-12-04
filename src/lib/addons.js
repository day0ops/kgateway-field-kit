import '../../addons/index.js';
import { FeatureManager } from './feature.js';
import { Logger } from './common.js';

/**
 * cert-manager, external-dns, and aws-load-balancer-controller are installed early, since
 * other addons depend on them being up (ClusterIssuers, DNS records, LoadBalancer Services).
 * Cleanup must defer all three to the end, in this order:
 * - cert-manager and external-dns should still be running while other addons' Certificates/
 *   DNS-bound Services are being torn down, so those get cleaned up rather than orphaned.
 * - aws-load-balancer-controller must go last of all: it clears the
 *   service.k8s.aws/resources finalizer on LoadBalancer Services, and removing it before
 *   those Services (including the ones cert-manager/external-dns may still be using) are
 *   deleted leaves them stuck forever.
 */
const CLEANUP_LAST_ORDER = ['cert-manager', 'external-dns', 'aws-load-balancer-controller'];

/**
 * Flattens an addon install directive's top-level fields (`namespace`, `version`,
 * `chartVersions`) into its `config` block for Feature construction.
 * @param {object} addon - one entry from `Profile.spec.addons[]`
 * @returns {object} merged config to pass to `FeatureManager.deploy`
 */
export function mergeAddonConfig(addon) {
  if (!addon) return {};
  const { config = {}, namespace, version, chartVersions } = addon;
  return {
    ...config,
    ...(namespace && { namespace }),
    ...(version && { version }),
    ...(chartVersions && { chartVersions }),
  };
}

/** Orchestrates installing/cleaning up a profile's `addons[]` list via `FeatureManager`. */
export class AddonInstaller {
  /**
   * Splits a profile's addons into pre/post-gateway groups.
   * @param {Array<object>} [addons]
   * @returns {{preGateway: object[], postGateway: object[]}}
   */
  static splitByGatewayDependency(addons = []) {
    const preGateway = [];
    const postGateway = [];
    for (const addon of addons || []) {
      (FeatureManager.requiresGateway(addon.name) ? postGateway : preGateway).push(addon);
    }
    return { preGateway, postGateway };
  }

  /**
   * Validates every addon's config before any are installed, so a missing
   * credential is caught before partially mutating the cluster.
   * @throws {Error} listing every addon that failed validation
   */
  static validateAddons(addons = []) {
    const errors = [];
    for (const addon of addons || []) {
      const FeatureClass = FeatureManager.features.get(addon.name);
      if (!FeatureClass) continue; // installAddon already warns-and-skips unregistered addons
      const feature = new FeatureClass(addon.name, mergeAddonConfig(addon));
      try {
        feature.validate();
      } catch (error) {
        errors.push(`${addon.name}: ${error.message}`);
      }
    }
    if (errors.length > 0) {
      throw new Error(`Addon validation failed:\n  - ${errors.join('\n  - ')}`);
    }
  }

  /** Installs each addon in order, skipping any with no registered Feature. */
  static async installAddons(addons = []) {
    if (!addons || addons.length === 0) {
      Logger.info('No addons to install');
      return;
    }
    for (const addon of addons) {
      await this.installAddon(addon);
    }
  }

  /** Installs one addon via `FeatureManager.deploy`; warns (does not throw) if unregistered. */
  static async installAddon(addon) {
    const { name, description } = addon;
    if (!FeatureManager.has(name)) {
      Logger.warn(`Addon '${name}' does not have a feature implementation, skipping`);
      return;
    }
    const accessHint = await FeatureManager.deploy(name, mergeAddonConfig(addon));
    if (description) Logger.info(description);
    return accessHint;
  }

  /** Reorders addons so cert-manager, external-dns, and aws-load-balancer-controller are
   * always last, in that relative order - see CLEANUP_LAST_ORDER's own docstring for why. */
  static sortForCleanup(addons = []) {
    const rest = (addons || []).filter(a => !CLEANUP_LAST_ORDER.includes(a.name));
    const deferred = CLEANUP_LAST_ORDER.flatMap(name =>
      (addons || []).filter(a => a.name === name),
    );
    return [...rest, ...deferred];
  }

  /** Cleans up each addon in cert-manager/external-dns/aws-load-balancer-controller-last order. */
  static async cleanupAddons(addons = []) {
    if (!addons || addons.length === 0) {
      Logger.info('No addons to clean up');
      return;
    }
    for (const addon of this.sortForCleanup(addons)) {
      await FeatureManager.cleanup(addon.name, mergeAddonConfig(addon));
    }
  }

  /** Sweeps every known addon by name, independent of any profile's tracked state. */
  static async cleanupAllAddons() {
    const allAddonNames = [
      'dev-portal',
      'argocd',
      'argo-rollouts',
      'telemetry',
      'keycloak',
      'external-dns',
      'cert-manager',
      'aws-load-balancer-controller',
    ];
    await this.cleanupAddons(allAddonNames.map(name => ({ name })));
  }
}
