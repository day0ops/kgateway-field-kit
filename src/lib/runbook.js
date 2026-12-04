import { readFile } from 'fs/promises';
import yaml from 'js-yaml';
import inquirer from 'inquirer';
import { ProfileManager } from './profiles.js';
import { ProfileSchema } from './profile-schema.js';
import { EnvironmentManager } from './environment.js';
import { InfraStateManager } from './infra-state.js';
import { UseCaseManager } from './usecases.js';
import { WalkthroughManager } from './walkthroughs.js';
import { FeatureManager } from './feature.js';
import {
  InstallAdapter,
  KGATEWAY_NAMESPACE,
  KGATEWAY_GATEWAY_NAME,
} from './runbook-adapters/install.js';
import { UseCaseAdapter } from './runbook-adapters/usecase.js';
import { WalkthroughAdapter } from './runbook-adapters/walkthrough.js';
import { Prompts } from './prompts.js';
import { escapeMarkdownHtml } from './runbook-adapters/md.js';
import { titleCase } from './runbook-adapters/titles.js';
import { runnableManifests, quoteShellReferences } from './runbook-adapters/manifest.js';
import { codifyDocument } from './runbook-adapters/prose.js';
import { readerVarsFrom } from './runbook-adapters/reader-vars.js';

/**
 * Slugify heading text into a URL anchor.
 * @param {string} text
 * @returns {string}
 */
export function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/ /g, '-');
}

// The four demo pillars this repo's use cases are organized around (see
// docs/superpowers/specs/2026-11-05-kgateway-field-kit-design.md), inferred from each use
// case's hyphenated name prefix (e.g. `routing-canary` -> Routing, `portal-api` -> Developer Portal).
const PILLAR_LABELS = {
  routing: 'Routing',
  auth: 'Auth',
  observability: 'Observability',
  portal: 'Developer Portal',
};
const PILLAR_ORDER = ['Routing', 'Auth', 'Observability', 'Developer Portal'];

/** @returns {string} the demo pillar a use case belongs to, title-casing an unrecognized prefix rather than failing closed. */
function pillarFor(useCaseName) {
  const prefix = useCaseName.split('-')[0];
  return PILLAR_LABELS[prefix] || titleCase(prefix);
}

/**
 * Stands in for provisioned infra state: one cluster per `{{infra.clusters.<name>.<path>}}`
 * reference found in `value`, with every referenced leaf set to a throwaway string that
 * `genericizeInfraStateForRunbook` then replaces with its `${INFRA_CLUSTERS_...}` placeholder.
 */
function infraStateFromReferences(value) {
  const clusters = new Map();
  for (const [, name, path] of JSON.stringify(value).matchAll(
    /\{\{infra\.clusters\.([^.}]+)\.([^}]+)\}\}/g,
  )) {
    const cluster = clusters.get(name) ?? { name };
    clusters.set(name, cluster);
    const keys = path.split('.');
    const leaf = keys.pop();
    const parent = keys.reduce((node, key) => (node[key] ??= {}), cluster);
    parent[leaf] = 'unprovisioned';
  }
  return { status: { clusters: [...clusters.values()] } };
}

/**
 * Assembles a full customer-facing runbook Markdown document from a Profile plus a selection
 * of its addons, use cases, and standalone walkthroughs.
 */
export class RunbookBuilder {
  /** @param {{title: string, profile: {name: string, file: string}, addons: string[], usecases: string[], walkthroughs: string[], projectRoot?: string}} selection */
  constructor(selection) {
    this.selection = selection;
    this.projectRoot = selection.projectRoot ?? process.cwd();
  }

  /**
   * Builds the full runbook: an environment-variables section (first, since every later command
   * references its placeholders), an Install section (prerequisites, kgateway/Gateway API, the base
   * and dedicated Gateways, component versions, selected addons), one `## Lab N` section per
   * selected use case and standalone walkthrough, then a Cleanup section.
   * @returns {Promise<string>} the assembled Markdown document
   */
  async build() {
    // FeatureManager's gateway ref is process-global; build() steers it per section, so restore
    // the caller's exact value (including "unset") rather than leaking the last section's ref.
    const originalGatewayRef = FeatureManager.gatewayRef;
    try {
      return await this._build();
    } finally {
      FeatureManager.gatewayRef = originalGatewayRef;
    }
  }

  async _build() {
    const { profile, genericizedEnv, mapping } = await this._loadGenericizedProfile();

    // The picker only offers addons the Profile declares; still honor which of those the user
    // actually selected - rendering every declared addon regardless would ignore that choice.
    const addons = (profile.addons || []).filter(addon =>
      this.selection.addons.includes(addon.name),
    );
    const filteredProfile = { ...profile, addons };

    // Live, post-Gateway addons and every use case run after installProxy() has pointed the ref
    // at the profile's Gateway (skygate-gateway when declared). No pre-Gateway addon reads it.
    FeatureManager.setGatewayRef(InstallAdapter.gatewayRefFor(filteredProfile));

    const { envVars, envExports } = await this._collectEnvironment(filteredProfile);
    const readerVars = readerVarsFrom(await this._collectMapping(mapping));

    const sections = [
      `# ${escapeMarkdownHtml(this.selection.title)}`,
      this._renderEnvironmentVariables(envVars, envExports, readerVars),
      await InstallAdapter.generate(filteredProfile, genericizedEnv),
    ];

    let labNum = 1;
    for (const name of this.selection.usecases) {
      sections.push(await UseCaseAdapter.generate(name, labNum, this.projectRoot));
      labNum += 1;
    }

    for (const name of this.selection.walkthroughs) {
      // A walkthrough runs as its own CLI invocation live, starting from the default ref - any
      // dedicated Gateway it needs, it points the ref at itself (e.g. skygate's `hostname`).
      FeatureManager.setGatewayRef({ name: KGATEWAY_GATEWAY_NAME, namespace: KGATEWAY_NAMESPACE });
      // WalkthroughAdapter renders only its own content (preProvision/screens/steps), never a
      // `## Lab N` heading of its own, unlike UseCaseAdapter - a standalone walkthrough needs
      // one prepended here so it reads consistently with a use-case lab section. Its screens
      // group under a "Walkthrough" heading, at the same depth as a use case's "Test It" screens.
      const body = await WalkthroughAdapter.generate(
        name,
        labNum,
        this.projectRoot,
        4,
        'Walkthrough',
      );
      const description = await WalkthroughAdapter.description(name, this.projectRoot);
      sections.push(
        [`## Lab ${labNum}: ${titleCase(name)}`, description, body].filter(Boolean).join('\n\n'),
      );
      labNum += 1;
    }

    const cleanup = await this._renderCleanup(filteredProfile);
    if (cleanup) sections.push(cleanup);

    const known = new Set([
      ...envVars.map(v => v.name),
      ...envExports.map(e => e.key),
      ...readerVars.map(v => v.name),
    ]);
    const document = codifyDocument(sections.join('\n\n---\n\n'));
    return quoteShellReferences(runnableManifests(document, known));
  }

  /**
   * Renders a final Cleanup section, latest lab first: what each selected walkthrough leaves
   * applied, then each selected use case's cleanup, then every selected addon's, in reverse
   * install order.
   * @returns {Promise<string>} rendered markdown, empty when there is nothing to clean up
   */
  async _renderCleanup(profile) {
    const parts = [];
    const { usecases: useCases, walkthroughs } = this.selection;
    for (let i = walkthroughs.length - 1; i >= 0; i--) {
      // Same starting ref the walkthrough's Lab section was rendered with.
      FeatureManager.setGatewayRef({ name: KGATEWAY_GATEWAY_NAME, namespace: KGATEWAY_NAMESPACE });
      const commands = await WalkthroughAdapter.cleanup(walkthroughs[i], this.projectRoot);
      // Walkthroughs are numbered after every use case.
      if (commands)
        parts.push(
          `### Lab ${useCases.length + i + 1}: ${titleCase(walkthroughs[i])}\n\n${commands}`,
        );
    }
    // A walkthrough's own features may have moved the ref (e.g. a dedicated-Gateway backend);
    // use-case cleanup must re-render against the same ref its Lab section was rendered with.
    FeatureManager.setGatewayRef(InstallAdapter.gatewayRefFor(profile));
    for (let i = useCases.length - 1; i >= 0; i--) {
      // Use cases are numbered first, from Lab 1, in selection order.
      parts.push(await UseCaseAdapter.cleanup(useCases[i], i + 1, this.projectRoot));
    }
    const addonCleanup = await InstallAdapter.cleanupFor(profile);
    if (addonCleanup) parts.push(addonCleanup);
    if (parts.length === 0) return '';

    return ['## Cleanup', 'Remove what this guide set up, in reverse order:', ...parts].join(
      '\n\n',
    );
  }

  /**
   * Loads the selected Profile and resolves its own `{{env.*}}` templates against its
   * Environment's genericized copy - decomposed the same way `UseCaseAdapter`/`WalkthroughAdapter`
   * load their own documents (raw doc -> schema normalize -> load Environment -> genericize ->
   * resolve), rather than `ProfileManager.load` (which resolves against the real Environment) -
   * so a Profile's own real domains/images (e.g. `skygateGateway.hostnames`, addon hostnames)
   * never reach `InstallAdapter` or this document.
   * @returns {Promise<{profile: object, genericizedEnv: object, mapping: Array}>}
   */
  async _loadGenericizedProfile() {
    const content = await readFile(this.selection.profile.file, 'utf8');
    const raw = yaml.load(content);
    let profile = ProfileSchema.normalize(raw, this.selection.profile.file);

    const environment = await EnvironmentManager.load(profile.environment);
    const { genericized, mapping } = EnvironmentManager.genericizeForRunbook(environment);
    // A runbook documents the install, so it never needs the infra to be provisioned: without
    // state, every {{infra.*}} reference the profile makes becomes a variable the reader sets.
    const infraState = profile.infra
      ? ((await InfraStateManager.load(profile.infra)) ?? infraStateFromReferences(profile))
      : null;
    const { genericized: genericizedInfra, mapping: infraMapping } =
      EnvironmentManager.genericizeInfraStateForRunbook(infraState);
    profile = EnvironmentManager.resolveAllTemplates(profile, genericized, genericizedInfra);

    return {
      profile: { ...profile, helmValues: profile.helmValues || {}, infra: profile.infra || null },
      genericizedEnv: genericized,
      mapping: [...mapping, ...infraMapping],
    };
  }

  /**
   * The Profile's placeholder mapping plus that of every selected use case's and walkthrough's own
   * environment, deduped by placeholder with the Profile's winning.
   */
  async _collectMapping(profileMapping) {
    const all = [...profileMapping];
    for (const name of this.selection.usecases) {
      all.push(...(await UseCaseAdapter.environmentMapping(name, this.projectRoot)));
    }
    for (const name of this.selection.walkthroughs) {
      all.push(...(await WalkthroughAdapter.environmentMapping(name, this.projectRoot)));
    }
    return all.filter((m, i) => all.findIndex(other => other.placeholder === m.placeholder) === i);
  }

  /**
   * Every credential and non-secret export the document references: the install's and selected
   * addons' (via `InstallAdapter`) plus the feature sidecars' of every selected use case and
   * walkthrough, each deduped by name with the first occurrence winning.
   * @returns {Promise<{envVars: Array<{name: string, required: boolean, description: string}>, envExports: Array<{key: string, value: string, group: string}>}>}
   */
  async _collectEnvironment(profile) {
    const allVars = [...(await InstallAdapter.envVarsFor(profile))];
    const allExports = [...(await InstallAdapter.envExportsFor(profile))];
    for (const name of this.selection.usecases) {
      allVars.push(...(await UseCaseAdapter.envVarsFor(name, this.projectRoot)));
      allExports.push(...(await UseCaseAdapter.envExportsFor(name, this.projectRoot)));
    }
    for (const name of this.selection.walkthroughs) {
      allVars.push(...(await WalkthroughAdapter.envVarsFor(name, this.projectRoot)));
      allExports.push(...(await WalkthroughAdapter.envExportsFor(name, this.projectRoot)));
    }
    return {
      envVars: allVars.filter((v, i) => allVars.findIndex(other => other.name === v.name) === i),
      envExports: allExports.filter(
        (e, i) => allExports.findIndex(other => other.key === e.key) === i,
      ),
    };
  }

  /**
   * Renders how this document's `${VAR}` references get their values: a credentials table, then
   * one copy-paste block of `export` lines for the credentials (empty, for the reader to fill),
   * the non-secret versions and settings, and the configuration values (domains, images, DNS and
   * infrastructure identifiers) with example values. Never prints the maintainer's real
   * configuration values.
   */
  _renderEnvironmentVariables(envVars, envExports, readerVars) {
    const lines = [
      '## Environment Variables',
      '',
      'Commands and manifests in this guide reference shell variables. Export every variable in the block below in the shell you run the guide from, replacing the empty credentials and the example configuration values with your own.',
      '',
      'Manifests are applied through a `kubectl apply -f - <<EOF` heredoc, so your shell fills in each variable as the command runs and nothing else in the manifest is touched. The values land inside double-quoted YAML strings, so avoid double quotes and backslashes in them.',
      '',
      'Credentials:',
      '',
      '| Variable | Required | Description |',
      '|----------|----------|-------------|',
      ...envVars.map(v => `| \`${v.name}\` | ${v.required ? 'Yes' : 'No'} | ${v.description} |`),
    ];

    // envExportsFor entries are non-secret by contract (versions, registries, namespaces), so
    // their literal values are safe to print. Credentials print as empty exports for the reader
    // to fill in; optional ones stay commented out so pasting never blanks a value already set.
    const required = envVars.filter(v => v.required);
    const optional = envVars.filter(v => !v.required);
    const block = [];
    if (required.length > 0) {
      block.push('# Credentials', ...required.map(v => `export ${v.name}=""`));
    }
    if (optional.length > 0) {
      if (block.length > 0) block.push('');
      block.push('# Optional', ...optional.map(v => `# export ${v.name}=""`));
    }
    if (envExports.length > 0) {
      if (block.length > 0) block.push('');
      block.push('# Versions and settings', ...envExports.map(e => `export ${e.key}="${e.value}"`));
    }
    if (readerVars.length > 0) {
      if (block.length > 0) block.push('');
      block.push(
        '# Configuration values (replace the examples with your own)',
        ...readerVars.map(v => `export ${v.name}="${v.example}"`),
      );
    }

    if (block.length > 0) {
      lines.push(
        '',
        '<details>',
        '<summary>Copy-paste export block</summary>',
        '',
        '```bash',
        ...block,
        '```',
        '',
        '</details>',
      );
    }

    return lines.join('\n');
  }
}

/** Builds interactive runbook-selection choices, and prompts for a full `RunbookSelection`. */
export class RunbookPicker {
  /**
   * Builds the full set of selectable choices for a runbook: the selected Profile's own
   * addons, its use cases (grouped by pillar), and standalone walkthroughs - excluding any
   * walkthrough already linked to a use case via that use case's `spec.testWith`.
   * @param {{name: string, file: string}} profile
   * @param {string} [projectRoot] - defaults to this project's own config directories
   * @returns {Promise<Array>} inquirer-shaped choices (interspersed with `inquirer.Separator`s);
   *   each real choice's `value` is `{ type: 'addon'|'usecase'|'walkthrough', name: string }`
   */
  static async buildChoices(profile, projectRoot) {
    // Only the addon names are needed, so the profile is read unresolved: resolving it would
    // demand provisioned infra state for any {{infra.*}} reference.
    const raw = yaml.load(await readFile(profile.file, 'utf8'));
    const addons = ProfileSchema.normalize(raw, profile.file).addons || [];
    const choices = [];

    if (addons.length > 0) {
      choices.push(new inquirer.Separator('Addons'));
      for (const addon of addons) {
        choices.push({ name: addon.name, value: { type: 'addon', name: addon.name } });
      }
    }

    const useCases = await UseCaseManager.list(projectRoot);
    const testWithNames = new Set();
    const useCasesByPillar = new Map();
    for (const useCase of useCases) {
      const loaded = await UseCaseManager.load(useCase.file);
      if (loaded.testWith) testWithNames.add(loaded.testWith);

      const pillar = pillarFor(useCase.name);
      if (!useCasesByPillar.has(pillar)) useCasesByPillar.set(pillar, []);
      useCasesByPillar.get(pillar).push(useCase);
    }

    const pillars = [...useCasesByPillar.keys()].sort((a, b) => {
      const indexA = PILLAR_ORDER.indexOf(a);
      const indexB = PILLAR_ORDER.indexOf(b);
      if (indexA === -1 && indexB === -1) return a.localeCompare(b);
      if (indexA === -1) return 1;
      if (indexB === -1) return -1;
      return indexA - indexB;
    });

    for (const pillar of pillars) {
      choices.push(new inquirer.Separator(pillar));
      for (const useCase of useCasesByPillar.get(pillar)) {
        choices.push({
          name: useCase.description ? `${useCase.name} - ${useCase.description}` : useCase.name,
          value: { type: 'usecase', name: useCase.name },
        });
      }
    }

    const walkthroughs = await WalkthroughManager.list(projectRoot);
    const standaloneWalkthroughs = walkthroughs.filter(w => !testWithNames.has(w.name));
    if (standaloneWalkthroughs.length > 0) {
      choices.push(new inquirer.Separator('Walkthroughs'));
      for (const walkthrough of standaloneWalkthroughs) {
        choices.push({
          name: walkthrough.description
            ? `${walkthrough.name} - ${walkthrough.description}`
            : walkthrough.name,
          value: { type: 'walkthrough', name: walkthrough.name },
        });
      }
    }

    return choices;
  }

  /**
   * Prompts interactively for a full runbook selection: a Profile (required - no "None"
   * option), a title, then a multi-select over `buildChoices`' output.
   * @returns {Promise<{title: string, profile: {name: string, file: string}, addons: string[], usecases: string[], walkthroughs: string[]}>}
   */
  static async prompt() {
    const profile = await ProfileManager.select();
    const title = await Prompts.input('Runbook title:', `${profile.name} Runbook`);
    const choices = await this.buildChoices(profile);
    const selected = await Prompts.multiSelect(
      'Select addons, use cases, and walkthroughs to include:',
      choices,
    );

    return {
      title,
      profile,
      addons: selected.filter(v => v.type === 'addon').map(v => v.name),
      usecases: selected.filter(v => v.type === 'usecase').map(v => v.name),
      walkthroughs: selected.filter(v => v.type === 'walkthrough').map(v => v.name),
    };
  }
}
