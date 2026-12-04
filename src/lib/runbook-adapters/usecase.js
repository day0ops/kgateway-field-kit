import { readFile } from 'fs/promises';
import yaml from 'js-yaml';
import { UseCaseManager } from '../usecases.js';
import { UseCaseSchema } from '../usecase-schema.js';
import { EnvironmentManager } from '../environment.js';
import {
  renderFeatureOrSidecar,
  featureEnvVarsFor,
  featureEnvExportsFor,
  loadSidecar,
  renderFeatureResources,
} from './feature-render.js';
import { WalkthroughAdapter } from './walkthrough.js';
import { escapeMarkdownHtml } from './md.js';
import { titleCase } from './titles.js';

// skygate's image lives in a private registry no customer can pull from, whatever they substitute.
const SKYGATE_NOTE =
  "skygate is Solo's demo flight-ops app; ask your SE for image access or substitute your own backend.";

/**
 * Renders a UseCase document's customer-facing "Lab N" runbook section: a namespace-creation
 * command, its declared features (in order), a note on skygate's image when it deploys skygate,
 * an optional mermaid diagram, and - when `spec.testWith` names a companion walkthrough - a nested
 * "Test It" subsection. Also renders the matching Cleanup subsection.
 */
export class UseCaseAdapter {
  /**
   * @param {string} name - UseCase metadata.name
   * @param {number} labNum - lab number for this section's heading
   * @param {string} [projectRoot=process.cwd()] - root directory for locating config/usecases,
   *   feature/addon sidecars, and the linked walkthrough (via `WalkthroughAdapter.generate`)
   * @returns {Promise<string>} rendered markdown
   * @throws {Error} if no use case named `name` is found under `projectRoot`
   */
  static async generate(name, labNum, projectRoot = process.cwd()) {
    const useCase = await this._find(name, projectRoot);
    const sections = [`## Lab ${labNum}: ${titleCase(name)}`];
    if (useCase.description) sections.push(escapeMarkdownHtml(useCase.description));
    const features = this._featureConfigs(name, useCase);

    // FeatureManager.deploy() ensures each feature's namespace exists live; dry-run skips that.
    const namespaces = [...new Set(features.map(f => f.config.namespace))];
    if (namespaces.length > 0) {
      sections.push(
        [
          `Create the lab's namespace${namespaces.length > 1 ? 's' : ''}:`,
          '',
          '```bash',
          ...namespaces.map(
            ns => `kubectl create namespace ${ns} --dry-run=client -o yaml | kubectl apply -f -`,
          ),
          '```',
        ].join('\n'),
      );
    }

    // Every feature renders here, in declared order, regardless of `direct`/`postSync` - the
    // runbook shows what each feature does, not how UseCaseDeployer would order/defer it live.
    for (const feature of features) {
      sections.push(await renderFeatureOrSidecar(feature.name, feature.config, projectRoot));
    }

    if (features.some(f => f.name === 'skygate')) {
      sections.push(SKYGATE_NOTE);
    }

    if (useCase.diagram) {
      sections.push('```mermaid\n' + useCase.diagram.trim() + '\n```');
    }

    if (useCase.testWith) {
      // Screens nest one level below this H3 "Test It" heading.
      const walkthroughContent = await WalkthroughAdapter.generate(
        useCase.testWith,
        labNum,
        projectRoot,
        4,
      );
      const description = await WalkthroughAdapter.description(useCase.testWith, projectRoot);
      sections.push(['### Test It', description, walkthroughContent].filter(Boolean).join('\n\n'));
    }

    return sections.join('\n\n');
  }

  /**
   * Credentials this use case's rendered section references: every feature sidecar's
   * `envVarsFor`, plus its linked `spec.testWith` walkthrough's (not deduped - the caller merges).
   * @param {string} name - UseCase metadata.name
   * @param {string} [projectRoot=process.cwd()]
   * @returns {Promise<Array<{name: string, required: boolean, description: string}>>}
   */
  static async envVarsFor(name, projectRoot = process.cwd()) {
    const vars = [];
    for (const feature of await this._renderedFeatures(name, projectRoot)) {
      vars.push(...(await featureEnvVarsFor(feature.name, feature.config, projectRoot)));
    }
    return vars;
  }

  /**
   * The placeholder mapping of this use case's own `spec.environment` and its linked walkthrough's,
   * which can differ from the Profile's, so the runbook defines every variable the section references.
   * @param {string} name - UseCase metadata.name
   * @param {string} [projectRoot=process.cwd()]
   * @returns {Promise<Array<{placeholder: string, value: string, path: string}>>}
   */
  static async environmentMapping(name, projectRoot = process.cwd()) {
    const useCase = await this._find(name, projectRoot);
    return [
      ...useCase.environmentMapping,
      ...(useCase.testWith
        ? await WalkthroughAdapter.environmentMapping(useCase.testWith, projectRoot)
        : []),
    ];
  }

  /**
   * Non-secret export values this use case's rendered section contributes: every feature
   * sidecar's `envExportsFor`, plus its linked walkthrough's (not deduped - the caller merges).
   * @param {string} name - UseCase metadata.name
   * @param {string} [projectRoot=process.cwd()]
   * @returns {Promise<Array<{key: string, value: string, group: string}>>}
   */
  static async envExportsFor(name, projectRoot = process.cwd()) {
    const exports = [];
    for (const feature of await this._renderedFeatures(name, projectRoot)) {
      exports.push(...(await featureEnvExportsFor(feature.name, feature.config, projectRoot)));
    }
    return exports;
  }

  /**
   * Renders the commands removing what this use case's section applied, under an H3 lab heading:
   * each sidecar's own `cleanup()` (if it exports one), then one block deleting every
   * generically-rendered resource outside the lab's namespace (reverse apply order) and finally
   * the lab namespace itself, which takes everything inside it along.
   * @param {string} name - UseCase metadata.name
   * @param {number} labNum - lab number, matching this use case's `## Lab N` heading
   * @param {string} [projectRoot=process.cwd()]
   * @returns {Promise<string>} rendered markdown
   */
  static async cleanup(name, labNum, projectRoot = process.cwd()) {
    const useCase = await this._find(name, projectRoot);
    const sections = [`### Lab ${labNum}: ${titleCase(name)}`];
    const deletes = [];

    for (const feature of this._featureConfigs(name, useCase).reverse()) {
      const sidecar = await loadSidecar(feature.name, projectRoot);
      if (sidecar) {
        const sidecarCleanup = sidecar.cleanup
          ? (await sidecar.cleanup(feature.config)).trimEnd()
          : '';
        if (sidecarCleanup) sections.push(sidecarCleanup);
        continue;
      }
      for (const resource of (
        await renderFeatureResources(feature.name, feature.config)
      ).reverse()) {
        const { name: resourceName, namespace } = resource.metadata;
        if (namespace === name) continue;
        const namespaceFlag = namespace ? ` -n ${namespace}` : '';
        deletes.push(
          `kubectl delete ${resource.kind} ${resourceName}${namespaceFlag} --ignore-not-found=true`,
        );
      }
    }

    // Only the lab's own namespace - a feature-overridden one may be shared, so it's left in place.
    deletes.push(`kubectl delete namespace ${name} --ignore-not-found=true`);
    sections.push(['```bash', ...deletes, '```'].join('\n'));
    return sections.join('\n\n');
  }

  /** @throws {Error} if no use case named `name` is found under `projectRoot` */
  static async _find(name, projectRoot) {
    const found = (await UseCaseManager.list(projectRoot)).find(u => u.name === name);
    if (!found) throw new Error(`Use case '${name}' not found`);
    return this._load(found.file);
  }

  /** Every feature this use case's section renders: its own, then its linked walkthrough's. */
  static async _renderedFeatures(name, projectRoot) {
    const useCase = await this._find(name, projectRoot);
    const features = this._featureConfigs(name, useCase);
    if (useCase.testWith)
      features.push(...(await WalkthroughAdapter.featureRefs(useCase.testWith, projectRoot)));
    return features;
  }

  /** Each feature's name and the config it renders with - the same config `UseCaseManager.renderUseCase` builds. */
  static _featureConfigs(name, useCase) {
    return useCase.features.map(feature => ({
      name: feature.name,
      config: {
        namespace: name,
        instanceName: feature.instanceName || feature.name,
        ...(feature.config || {}),
      },
    }));
  }

  /**
   * Loads a UseCase document the same way `UseCaseManager.load` does, except templates resolve
   * against a genericized Environment (`EnvironmentManager.genericizeForRunbook`) rather than the
   * real one - the only difference from `UseCaseManager.load`'s own internals - so SE-private
   * domains/images never appear literally in generated output.
   * @returns {Promise<object>} the resolved use-case spec, with `features` always present
   */
  static async _load(useCaseFile) {
    const content = await readFile(useCaseFile, 'utf8');
    const raw = yaml.load(content);
    let useCase = UseCaseSchema.normalize(raw, useCaseFile);

    let mapping = [];
    if (useCase.environment) {
      const environment = await EnvironmentManager.load(useCase.environment);
      const { genericized, mapping: environmentMapping } =
        EnvironmentManager.genericizeForRunbook(environment);
      mapping = environmentMapping;
      useCase = EnvironmentManager.resolveAllTemplates(useCase, genericized, null);
    }

    return {
      ...useCase,
      features: useCase.features || [],
      description: UseCaseSchema.getDescription(raw),
      environmentMapping: mapping,
    };
  }
}
