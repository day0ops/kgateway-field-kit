import { TerraformCloudRunner } from './terraform-cloud.js';

const RUNNER_REGISTRY = new Map([['eks', TerraformCloudRunner]]);

/**
 * Looks up the provisioner runner class registered for a provider type.
 * @returns {typeof import('./base.js').BaseProvisionerRunner}
 * @throws {Error} if no runner is registered for the type
 */
export function getProvisionerRunner(type) {
  const RunnerClass = RUNNER_REGISTRY.get(type);
  if (!RunnerClass) {
    const available = Array.from(RUNNER_REGISTRY.keys()).join(', ');
    throw new Error(`Unknown provisioner type: '${type}'. Available types: ${available}`);
  }
  return RunnerClass;
}

/** Registers (or overrides) the runner class used for a given provider type. */
export function registerProvisionerRunner(type, runnerClass) {
  RUNNER_REGISTRY.set(type, runnerClass);
}

/** @returns {string[]} all registered provisioner type identifiers */
export function getAvailableProvisionerTypes() {
  return Array.from(RUNNER_REGISTRY.keys());
}

/** @returns {boolean} whether a runner is registered for the given provider type */
export function isProvisionerTypeSupported(type) {
  return RUNNER_REGISTRY.has(type);
}

export { BaseProvisionerRunner } from './base.js';
export { TerraformCloudRunner } from './terraform-cloud.js';
