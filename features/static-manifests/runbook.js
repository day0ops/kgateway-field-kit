import yaml from 'js-yaml';
import { StaticManifestsFeature } from './index.js';
import { deleteCommand } from '../../src/lib/runbook-adapters/feature-render.js';

/**
 * Renders every configured raw resource as its own ```yaml block (via StaticManifestsFeature's
 * own constructor, so namespace defaulting always matches what deploy() actually applies), then
 * any `labelPatches` as ```bash `kubectl label` commands - never inside a yaml fence, since a
 * label patch has no k8s kind of its own to render as YAML.
 * @param {object} cfg - resolved feature config (namespace, resources, labelPatches).
 * @returns {string} markdown
 */
export function generate(cfg) {
  const feature = new StaticManifestsFeature('static-manifests', cfg);
  const parts = [];

  for (const resource of feature.resources) {
    parts.push('```yaml', yaml.dump(resource, { lineWidth: -1, indent: 2 }).trim(), '```', '');
  }

  if (feature.labelPatches.length > 0) {
    parts.push('```bash');
    for (const patch of feature.labelPatches) {
      parts.push(
        `kubectl ${StaticManifestsFeature.buildLabelArgs(patch, feature.namespace).join(' ')}`,
      );
    }
    parts.push('```', '');
  }

  return parts.join('\n');
}

/**
 * Renders the commands `StaticManifestsFeature#cleanup()` runs: delete every configured resource
 * (reverse apply order), then remove each `labelPatches` entry's keys.
 * @param {object} cfg - resolved feature config (namespace, resources, labelPatches).
 * @returns {string} markdown, empty when there is nothing to remove
 */
export function cleanup(cfg) {
  const feature = new StaticManifestsFeature('static-manifests', cfg);
  const commands = [
    ...feature.cleanupTargets().map(deleteCommand),
    ...feature.labelPatches.map(
      patch =>
        `kubectl ${StaticManifestsFeature.buildUnlabelArgs(patch, feature.namespace).join(' ')}`,
    ),
  ];
  return commands.length > 0 ? ['```bash', ...commands, '```'].join('\n') : '';
}
