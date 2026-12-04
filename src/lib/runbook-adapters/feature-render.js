import { existsSync } from 'fs';
import { join } from 'path';
import yaml from 'js-yaml';
import { FeatureManager } from '../feature.js';

/**
 * Loads a feature or addon's hand-written runbook sidecar: `features/<name>/runbook.js` first,
 * then `addons/<name>/runbook.js`.
 * @param {string} name - feature/addon identifier
 * @param {string} [projectRoot=process.cwd()] - root directory for locating sidecars
 * @returns {Promise<?object>} the sidecar module, or null if neither file exists
 */
export async function loadSidecar(name, projectRoot = process.cwd()) {
  for (const dir of ['features', 'addons']) {
    const sidecarPath = join(projectRoot, dir, name, 'runbook.js');
    if (existsSync(sidecarPath)) return import(sidecarPath);
  }
  return null;
}

/**
 * Renders a feature or addon's dry-run documentation via its hand-written sidecar,
 * or via generic FeatureManager dry-run if no sidecar exists. Checks disk state
 * (existsSync) BEFORE attempting any execution: a feature's direct KubernetesHelper.helm()
 * calls are not dry-run-safe (only Feature.applyResource() respects dryRun flag),
 * so sidecar existence must gate the decision path.
 * @param {string} name - feature/addon identifier
 * @param {object} config - configuration to pass to sidecar or FeatureManager
 * @param {string} [projectRoot=process.cwd()] - root directory for locating sidecars
 * @returns {Promise<string>} rendered documentation (sidecar output or markdown-wrapped YAML)
 */
export async function renderFeatureOrSidecar(name, config, projectRoot = process.cwd()) {
  const sidecar = await loadSidecar(name, projectRoot);
  if (sidecar) return (await sidecar.generate(config)).trimEnd();
  const docs = await FeatureManager.deploy(name, config, { dryRun: true });
  return (docs || []).map(doc => '```yaml\n' + doc.trim() + '\n```').join('\n\n');
}

/**
 * Environment variables a feature's rendered output needs: the union (deduped by name) of its
 * sidecar's `envVarsFor` and the feature class's own `envVars()`, so a feature rendered via
 * generic dry-run is covered too.
 * @param {string} name - feature/addon identifier
 * @param {object} config - configuration to pass to the sidecar
 * @param {string} [projectRoot=process.cwd()] - root directory for locating sidecars
 * @returns {Promise<Array<{name: string, required: boolean, description: string}>>}
 */
export async function featureEnvVarsFor(name, config, projectRoot = process.cwd()) {
  const sidecar = await loadSidecar(name, projectRoot);
  const vars = [
    ...(sidecar?.envVarsFor ? await sidecar.envVarsFor(config) : []),
    ...FeatureManager.envVars(name, config),
  ];
  return vars.filter((v, i) => vars.findIndex(other => other.name === v.name) === i);
}

/**
 * Non-secret values (versions, registries, namespaces) a feature's sidecar contributes to the
 * runbook's export block: its `envExportsFor`, or none for a feature without one.
 * @param {string} name - feature/addon identifier
 * @param {object} config - configuration to pass to the sidecar
 * @param {string} [projectRoot=process.cwd()] - root directory for locating sidecars
 * @returns {Promise<Array<{key: string, value: string, group: string}>>}
 */
export async function featureEnvExportsFor(name, config, projectRoot = process.cwd()) {
  const sidecar = await loadSidecar(name, projectRoot);
  return sidecar?.envExportsFor ? sidecar.envExportsFor(config) : [];
}

/** The `kubectl delete` command for one resource, tolerating it already being gone. */
export function deleteCommand({ kind, name, namespace }) {
  return `kubectl delete ${kind} ${name}${namespace ? ` -n ${namespace}` : ''} --ignore-not-found=true`;
}

/**
 * Renders the commands that remove what a feature applied, matching its live `cleanup()`. A
 * feature with a sidecar rendered its own content, so only the sidecar's `cleanup(cfg)` (if any)
 * applies - the same rule `UseCaseAdapter.cleanup` follows. Otherwise the feature's own
 * `cleanupTargets()`, else a delete per resource its dry-run render emits (reverse apply order).
 * Always rendered with `force: true` - a written runbook documents the complete teardown (every
 * resource the matching setup created), not the interactive `clean` CLI's "skip costly-to-
 * reprovision resources by default" behavior.
 * @param {string} name - feature/addon identifier
 * @param {object} config - the config the feature was (or is being) cleaned up with
 * @param {string} [projectRoot=process.cwd()]
 * @returns {Promise<string>} markdown, empty when there is nothing to remove
 */
export async function renderFeatureCleanup(name, config, projectRoot = process.cwd()) {
  const sidecar = await loadSidecar(name, projectRoot);
  if (sidecar) return sidecar.cleanup ? (await sidecar.cleanup(config)).trimEnd() : '';
  const targets =
    FeatureManager.cleanupTargets(name, { ...config, force: true }) ??
    (await renderFeatureResources(name, config))
      .filter(r => r.kind && r.metadata?.name)
      .reverse()
      .map(r => ({ kind: r.kind, name: r.metadata.name, namespace: r.metadata.namespace }));
  return targets.length > 0 ? ['```bash', ...targets.map(deleteCommand), '```'].join('\n') : '';
}

/**
 * The Kubernetes resources a sidecar-less feature's generic dry-run render emits, in apply order -
 * what a reader applied from `renderFeatureOrSidecar`'s output, and so what cleanup must delete.
 * @param {string} name - registered feature name
 * @param {object} config - configuration to pass to FeatureManager
 * @returns {Promise<Array<{kind: string, metadata: {name: string, namespace?: string}}>>}
 */
export async function renderFeatureResources(name, config) {
  const docs = await FeatureManager.deploy(name, config, { dryRun: true });
  return (docs || []).map(doc => yaml.load(doc)).filter(Boolean);
}
