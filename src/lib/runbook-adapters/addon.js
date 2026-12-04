import { mergeAddonConfig } from '../addons.js';

export class AddonAdapter {
  /**
   * Extract addon names from a profile's addon entries.
   * @param {Array<object>} profileAddons - entries from Profile.spec.addons[]
   * @returns {string[]} addon names in order
   */
  static knownAddons(profileAddons) {
    return profileAddons.map(a => a.name);
  }

  /**
   * Delegate to the named addon's sidecar envVarsFor function.
   * @param {string} name - addon name
   * @param {object} addonEntry - raw entry from Profile.spec.addons[]
   * @returns {Promise<Array>} environment variables the addon requires
   */
  static async envVarsFor(name, addonEntry) {
    const sidecar = await import(`../../../addons/${name}/runbook.js`);
    const config = mergeAddonConfig(addonEntry);
    return sidecar.envVarsFor(config);
  }

  /**
   * Delegate to the named addon's sidecar envExportsFor function.
   * @param {string} name - addon name
   * @param {object} addonEntry - raw entry from Profile.spec.addons[]
   * @returns {Promise<Array>} variables the addon exports for the runbook config block
   */
  static async envExportsFor(name, addonEntry) {
    const sidecar = await import(`../../../addons/${name}/runbook.js`);
    const config = mergeAddonConfig(addonEntry);
    return sidecar.envExportsFor(config);
  }

  /**
   * Delegate to the named addon's sidecar generate function.
   * @param {string} name - addon name
   * @param {object} addonEntry - raw entry from Profile.spec.addons[]
   * @returns {Promise<string>} markdown install steps for the addon
   */
  static async generate(name, addonEntry) {
    const sidecar = await import(`../../../addons/${name}/runbook.js`);
    const config = mergeAddonConfig(addonEntry);
    return sidecar.generate(config);
  }

  /**
   * Delegate to the named addon's sidecar cleanup function.
   * @param {string} name - addon name
   * @param {object} addonEntry - raw entry from Profile.spec.addons[]
   * @returns {Promise<string>} markdown cleanup steps for the addon
   */
  static async cleanupFor(name, addonEntry) {
    const sidecar = await import(`../../../addons/${name}/runbook.js`);
    const config = mergeAddonConfig(addonEntry);
    return sidecar.cleanup(config);
  }
}
