#!/usr/bin/env node

import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { Command } from 'commander';
import chalk from 'chalk';
import figlet from 'figlet';
import { CLI_VERSION, CLI_DESCRIPTION } from './lib/version.js';
import { Logger, KubernetesHelper, checkDependencies } from './lib/common.js';
import { ProfileManager } from './lib/profiles.js';
import { InfraStateManager } from './lib/infra-state.js';
import { InfraManager } from './lib/infra-manager.js';
import { KgatewayManager } from './lib/kgateway.js';
import { Prompts } from './lib/prompts.js';
import { AddonInstaller } from './lib/addons.js';
import { UseCaseManager, UseCaseDeployer } from './lib/usecases.js';
import { WalkthroughManager } from './lib/walkthroughs.js';
import { runWalkthrough, cleanWalkthrough } from './lib/walkthrough-runner.js';
import { RunbookPicker, RunbookBuilder } from './lib/runbook.js';
import { HtmlRenderer } from './lib/runbook-html.js';

const program = new Command();

function showBanner() {
  const banner = figlet.textSync('kgateway', { font: 'Standard', horizontalLayout: 'default' });
  console.log(chalk.blue(banner));
  console.log(chalk.gray(`  kgateway Field Kit v${CLI_VERSION}\n`));
}

/**
 * Applies an explicit --context flag, if given, taking priority over any other kube-context
 * resolution a command would otherwise do.
 * @returns {boolean} whether an explicit context was applied
 */
function applyContextOption(options) {
  if (!options.context) return false;
  KubernetesHelper.setDefaultContext(options.context);
  Logger.info(`Using kubectl context: ${options.context}`);
  return true;
}

program
  .name('kgwfk')
  .description(CLI_DESCRIPTION)
  .version(CLI_VERSION)
  .hook('preAction', () => {
    showBanner();
  });

program
  .command('version')
  .description('Show version information')
  .option('-s, --short', 'Show version number only')
  .action(options => {
    if (options.short) {
      console.log(CLI_VERSION);
    } else {
      console.log(`kgwfk version ${CLI_VERSION}`);
    }
  });

program
  .command('check-deps')
  .description('Check required dependencies are installed')
  .action(async () => {
    const ok = await checkDependencies();
    process.exit(ok ? 0 : 1);
  });

/**
 * Resolves which infra profile `base install` should bind to.
 * Order: --infra flag > profile's declared infra > kubectl context match >
 * sole provisioned infra profile > interactive prompt (if ambiguous).
 * @param {{infra: ?string}} profile - loaded Profile, for its optional infra binding
 * @param {?string} cliInfraFlag - value of the --infra CLI flag, if given
 * @returns {Promise<?string>} the resolved infra name, or null for BYO/local (no provisioned infra)
 */
export async function resolveInfraForInstall(profile, cliInfraFlag) {
  const explicit = cliInfraFlag || profile.infra || null;
  const resolved = await InfraStateManager.resolveInfraName(explicit);
  if (resolved) return resolved;

  const provisioned = (await InfraStateManager.listInfraProfiles()).filter(p => p.provisioned);
  if (provisioned.length > 1) {
    const choices = provisioned.map(p => ({ name: `${p.name} (${p.provider})`, value: p.name }));
    return Prompts.select('Multiple provisioned infra profiles found, which one?', choices);
  }

  return null;
}

async function baseInstallAction(options) {
  try {
    KgatewayManager.checkLicenseKey();
  } catch (error) {
    Logger.error(error.message);
    process.exitCode = 1;
    return;
  }

  let profileName = options.profile;
  let profileFile;

  if (profileName) {
    const profiles = await ProfileManager.list();
    const match = profiles.find(p => p.name === profileName);
    if (!match) {
      Logger.error(`Profile '${profileName}' not found. Run: kgwfk profile list`);
      process.exitCode = 1;
      return;
    }
    profileFile = match.file;
  } else if (options.prompt === false) {
    Logger.error(
      'No profile specified. Pass -p/--profile, or omit --no-prompt to select interactively.',
    );
    process.exitCode = 1;
    return;
  } else {
    const selected = await ProfileManager.select();
    profileName = selected.name;
    profileFile = selected.file;
  }

  const profile = await ProfileManager.load(profileFile);

  if (!applyContextOption(options)) {
    const infraName = await resolveInfraForInstall(profile, options.infra);

    if (infraName) {
      Logger.info(`Using infra profile: ${infraName}`);
      await InfraStateManager.applyKubeContext(infraName);
    } else {
      Logger.info(
        'No provisioned infra profile resolved; using the active kubectl context directly (BYO/local)',
      );
    }
  }

  if (!(await KubernetesHelper.isClusterAccessible())) {
    Logger.error(
      'Cannot reach the Kubernetes cluster. Check your kubeconfig/context and try again.',
    );
    process.exitCode = 1;
    return;
  }

  const { preGateway, postGateway } = AddonInstaller.splitByGatewayDependency(profile.addons || []);

  if (!options.skipAddons) {
    try {
      AddonInstaller.validateAddons([...preGateway, ...postGateway]);
    } catch (error) {
      Logger.error(error.message);
      process.exitCode = 1;
      return;
    }
  }

  await KgatewayManager.installCRDs(profileFile);

  if (!options.skipAddons && preGateway.length > 0) {
    Logger.info(`Installing ${preGateway.length} prerequisite addon(s)...`);
    await AddonInstaller.installAddons(preGateway);
  }

  await KgatewayManager.install(profileFile);
  await KgatewayManager.installProxy(profileFile);

  if (!options.skipAddons && postGateway.length > 0) {
    Logger.info(`Installing ${postGateway.length} post-install addon(s)...`);
    await AddonInstaller.installAddons(postGateway);
  }

  await KgatewayManager.recordInstallState({ profileName });

  Logger.success(`kgateway installed successfully using profile '${profileName}'`);
}

/**
 * Resolves a named installation profile's infra binding and applies its kubectl context,
 * mirroring baseInstallAction's binding logic. Degrades gracefully (logging at info level,
 * never throwing) when the profile can't be found/loaded locally, so callers fall through to
 * whatever kubectl context is already active.
 * @param {?string} profileName - installation profile name to look up in config/profiles
 * @param {?string} cliInfraFlag - value of the --infra CLI flag, if given
 * @returns {Promise<?string>} the resolved infra name, or null if none could be resolved/applied
 */
export async function applyInfraBindingForProfile(profileName, cliInfraFlag) {
  if (!profileName) return null;

  try {
    const profiles = await ProfileManager.list();
    const match = profiles.find(p => p.name === profileName);
    if (!match) {
      Logger.info(
        `Profile '${profileName}' not found locally; using the active kubectl context directly`,
      );
      return null;
    }

    const profile = await ProfileManager.load(match.file);
    const infraName = await resolveInfraForInstall(profile, cliInfraFlag);

    if (infraName) {
      Logger.info(`Using infra profile: ${infraName}`);
      await InfraStateManager.applyKubeContext(infraName);
    }

    return infraName;
  } catch (error) {
    Logger.info(`Could not resolve infra binding for profile '${profileName}': ${error.message}`);
    return null;
  }
}

/** Loads a profile's `addons[]` by name, returning `[]` if the profile can't be resolved. */
export async function loadAddonsForProfile(profileName) {
  if (!profileName) return [];
  try {
    const profiles = await ProfileManager.list();
    const match = profiles.find(p => p.name === profileName);
    if (!match) return [];
    const profile = await ProfileManager.load(match.file);
    return profile.addons || [];
  } catch {
    return [];
  }
}

/** Loads a profile by name, resolving its file via the local profile list. Returns null if not found. */
export async function loadProfileByName(profileName) {
  if (!profileName) return null;
  try {
    const profiles = await ProfileManager.list();
    const match = profiles.find(p => p.name === profileName);
    if (!match) return null;
    return await ProfileManager.load(match.file);
  } catch {
    return null;
  }
}

async function baseCleanAction(options) {
  const profileName = options.profile || (await KgatewayManager.getInstalledProfile());

  if (!applyContextOption(options)) {
    await applyInfraBindingForProfile(profileName, options.infra);
  }

  if (options.prompt !== false) {
    const message = options.addons
      ? `Uninstall kgateway${profileName ? ` (profile: ${profileName})` : ''}, its addons, and the kgateway + Gateway API CRDs?`
      : `Uninstall kgateway${profileName ? ` (profile: ${profileName})` : ''}?`;
    const confirmed = await Prompts.confirm(message, false);
    if (!confirmed) {
      Logger.info('Aborted');
      return;
    }
  }

  let profile = null;
  if (options.addons) {
    const addons = await loadAddonsForProfile(profileName);
    await AddonInstaller.cleanupAddons(addons);
    profile = await loadProfileByName(profileName);
  }

  await KgatewayManager.uninstall({ deleteAddons: options.addons, profile });
  Logger.success('kgateway base install cleaned up');
}

const base = program.command('base').description('Base kgateway installation');

base
  .command('install')
  .description('Install Solo Enterprise for kgateway using a profile')
  .option('-p, --profile <name>', 'Profile to install')
  .option('--infra <name>', 'Infra profile to bind to (overrides the profile default)')
  .option('--context <name>', 'kubectl context to use (overrides infra-based resolution entirely)')
  .option('--no-prompt', 'Do not prompt interactively; -p/--profile is required')
  .option('--skip-addons', 'Skip addon installation')
  .action(baseInstallAction);

base
  .command('clean')
  .description('Uninstall kgateway (does not touch provisioned infra)')
  .option(
    '-p, --profile <name>',
    'Profile name, used to resolve the infra context before uninstalling',
  )
  .option('--infra <name>', 'Infra profile to bind to (overrides the profile default)')
  .option('--context <name>', 'kubectl context to use (overrides infra-based resolution entirely)')
  .option('--no-prompt', 'Skip the confirmation prompt')
  .option('-a, --addons', 'Also remove profile-based addons and the kgateway + Gateway API CRDs')
  .action(baseCleanAction);

base
  .command('clean-addons')
  .description('Remove every known addon, independent of any profile')
  .option('--context <name>', 'kubectl context to use')
  .option('--no-prompt', 'Skip the confirmation prompt')
  .action(async options => {
    applyContextOption(options);

    if (options.prompt !== false) {
      const confirmed = await Prompts.confirm('Remove every known addon from the cluster?', false);
      if (!confirmed) {
        Logger.info('Aborted');
        return;
      }
    }
    await AddonInstaller.cleanupAllAddons();
    Logger.success('All addons cleaned up');
  });

/**
 * Formats infra profile summaries for display.
 * @param {Array<{name: string, provider: string, phase: string, provisioned: boolean, error: ?string}>} profiles
 * @returns {string} one line per profile, or a helpful message when there are none
 */
export function formatInfraList(profiles) {
  if (profiles.length === 0) return 'No infra profiles found in config/infra/';

  const lines = profiles.map(p => {
    const state = p.provisioned ? 'provisioned' : p.phase;
    const errorSuffix = p.error ? ` - ${p.error}` : '';
    return `  ${p.name.padEnd(28)} ${p.provider.padEnd(8)} ${state}${errorSuffix}`;
  });

  return ['Infra profiles:', ...lines].join('\n');
}

/**
 * Formats installation profile summaries for display.
 * @param {Array<{name: string, description: string}>} profiles
 * @returns {string} one line per profile, or a helpful message when there are none
 */
export function formatProfileList(profiles) {
  if (profiles.length === 0) return 'No profiles found in config/profiles/';

  const lines = profiles.map(p =>
    p.description ? `  ${p.name.padEnd(28)} ${p.description}` : `  ${p.name}`,
  );

  return ['Profiles:', ...lines].join('\n');
}

/**
 * Resolves the infra profile name for cloud commands, prompting interactively if not given.
 * @param {?string} explicitName - value of the -p/--profile CLI flag, if given
 * @throws {Error} if no infra profiles exist to choose from
 * @returns {Promise<string>} the resolved infra profile name
 */
async function selectInfraProfileName(explicitName) {
  if (explicitName) return explicitName;

  const profiles = await InfraManager.list();
  if (profiles.length === 0) {
    throw new Error('No infra profiles found in config/infra/');
  }

  const choices = profiles.map(p => ({ name: `${p.name} (${p.provider})`, value: p.name }));
  return Prompts.select('Select infra profile:', choices);
}

const infra = base.command('infra').description('Infra provisioning commands');
const cloud = infra.command('cloud').description('Cloud infra provisioning (Terraform)');

cloud
  .command('list')
  .description('List infra profiles and their provisioning state')
  .action(async () => {
    console.log(formatInfraList(await InfraManager.list()));
  });

cloud
  .command('provision')
  .description('Provision an infra profile')
  .option('-p, --profile <name>', 'Infra profile name')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(async options => {
    const name = await selectInfraProfileName(options.profile);

    if (!options.yes) {
      const confirmed = await Prompts.confirm(
        `Provision infra profile '${name}'? This may create real cloud resources.`,
        false,
      );
      if (!confirmed) {
        Logger.info('Aborted');
        return;
      }
    }

    await new InfraManager(name).provision({ autoApprove: !!options.yes });
  });

cloud
  .command('destroy')
  .description('Destroy a provisioned infra profile')
  .option('-p, --profile <name>', 'Infra profile name')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(async options => {
    const name = await selectInfraProfileName(options.profile);

    if (!options.yes) {
      const confirmed = await Prompts.confirm(
        `Destroy infra profile '${name}'? This is irreversible.`,
        false,
      );
      if (!confirmed) {
        Logger.info('Aborted');
        return;
      }
    }

    await new InfraManager(name).destroy({ autoApprove: !!options.yes });
  });

cloud
  .command('sleep')
  .description("Scale an EKS profile's worker nodes to zero on demand")
  .option('-p, --profile <name>', 'Infra profile name')
  .option('-c, --cluster <index>', 'Cluster index to target (default: all clusters)')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .option('--dry-run', 'Print the AWS CLI command without executing it')
  .action(async options => {
    const name = await selectInfraProfileName(options.profile);

    if (!options.yes) {
      const confirmed = await Prompts.confirm(
        `Sleep worker nodes for infra profile '${name}'?`,
        false,
      );
      if (!confirmed) {
        Logger.info('Aborted');
        return;
      }
    }

    await new InfraManager(name).nodeSleep('sleep', {
      clusterIndex: options.cluster !== undefined ? Number(options.cluster) : undefined,
      dryRun: options.dryRun,
    });
    Logger.success(`Worker nodes asleep for: ${name}`);
  });

cloud
  .command('wake')
  .description("Scale an EKS profile's worker nodes back up to its configured size")
  .option('-p, --profile <name>', 'Infra profile name')
  .option('-c, --cluster <index>', 'Cluster index to target (default: all clusters)')
  .option('--dry-run', 'Print the AWS CLI command without executing it')
  .action(async options => {
    const name = await selectInfraProfileName(options.profile);
    await new InfraManager(name).nodeSleep('wake', {
      clusterIndex: options.cluster !== undefined ? Number(options.cluster) : undefined,
      dryRun: options.dryRun,
    });
    Logger.success(`Worker nodes awake for: ${name}`);
  });

cloud
  .command('status')
  .description('Show infra profile status')
  .option('-p, --profile <name>', 'Infra profile name (shows all when omitted)')
  .action(async options => {
    if (options.profile) {
      const status = await new InfraManager(options.profile).status();
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    console.log(formatInfraList(await InfraManager.list()));
  });

cloud
  .command('env')
  .description('Print the sourceable environment file path (or its contents with --print)')
  .option('-p, --profile <name>', 'Infra profile name')
  .option('--print', 'Print the env file contents instead of its path')
  .action(async options => {
    const name = await selectInfraProfileName(options.profile);
    const envShPath = InfraStateManager.getEnvShPath(name);

    if (options.print) {
      console.log(await readFile(envShPath, 'utf8'));
    } else {
      console.log(`source ${envShPath}`);
    }
  });

const profile = program.command('profile').description('Installation profile commands');

profile
  .command('list')
  .description('List available installation profiles')
  .action(async () => {
    console.log(formatProfileList(await ProfileManager.list()));
  });

/**
 * Formats use case summaries for display.
 * @param {Array<{name: string, description: string}>} useCases
 * @returns {string} one line per use case, or a helpful message when there are none
 */
export function formatUseCaseList(useCases) {
  if (useCases.length === 0) return 'No use cases found in config/usecases/';

  const lines = useCases.map(u =>
    u.description ? `  ${u.name.padEnd(28)} ${u.description}` : `  ${u.name}`,
  );

  return ['Use cases:', ...lines].join('\n');
}

/**
 * Resolves a use case name, prompting interactively if not given.
 * @param {?string} explicitName - value of the -n/--name CLI flag, if given
 * @throws {Error} if no use cases exist to choose from
 * @returns {Promise<string>} the resolved use case name
 */
async function selectUseCaseName(explicitName) {
  if (explicitName) return explicitName;

  const useCases = await UseCaseManager.list();
  if (useCases.length === 0) {
    throw new Error('No use cases found in config/usecases/');
  }

  const choices = useCases.map(u => ({
    name: u.description ? `${u.name} (${u.description})` : u.name,
    value: u.name,
  }));
  return Prompts.select('Select use case:', choices);
}

const usecase = program
  .command('usecase')
  .description('Demo use cases (direct-apply by default, GitOps where configured)');

usecase
  .command('list')
  .description('List available use cases')
  .action(async () => {
    console.log(formatUseCaseList(await UseCaseManager.list()));
  });

usecase
  .command('status')
  .description("Show a use case's deploy status")
  .option('-n, --name <name>', 'Use case name')
  .option('--context <name>', 'kubectl context to use')
  .action(async options => {
    applyContextOption(options);
    const name = await selectUseCaseName(options.name);
    await UseCaseDeployer.status(name);
  });

usecase
  .command('deploy')
  .description('Render and deploy a use case')
  .option('-n, --name <name>', 'Use case name')
  .option(
    '--timeout <seconds>',
    'How long to wait for resources to become ready (or, for GitOps-managed use cases, for ArgoCD to report healthy)',
    '300',
  )
  .option('--context <name>', 'kubectl context to use')
  .option('-y, --yes', 'Non-interactive: skip step-by-step prompts and run all steps automatically')
  .option('--no-test', 'Skip running use case tests after deploy')
  .action(async options => {
    applyContextOption(options);
    try {
      const name = await selectUseCaseName(options.name);

      if (!options.yes) {
        const confirmed = await Prompts.confirm(`Deploy use case '${name}'?`, false);
        if (!confirmed) {
          Logger.info('Aborted');
          return;
        }
      }

      await UseCaseDeployer.deploy(name, {
        timeout: Number(options.timeout),
        runTests: options.test,
      });
    } catch (error) {
      Logger.error(error.message);
      process.exitCode = 1;
    }
  });

usecase
  .command('clean')
  .description("Remove a use case's deployed resources")
  .option('-n, --name <name>', 'Use case name')
  .option('--no-prompt', 'Skip the confirmation prompt')
  .option('--context <name>', 'kubectl context to use')
  .option('-f, --force', 'Force removal of everything, including resources skipped by default')
  .action(async options => {
    applyContextOption(options);
    try {
      const name = await selectUseCaseName(options.name);
      if (options.prompt !== false) {
        const confirmed = await Prompts.confirm(`Remove use case '${name}'?`, false);
        if (!confirmed) {
          Logger.info('Aborted');
          return;
        }
      }
      await UseCaseDeployer.clean(name, { force: options.force });
    } catch (error) {
      Logger.error(error.message);
      process.exitCode = 1;
    }
  });

/**
 * Formats walkthrough summaries for display.
 * @param {Array<{name: string, description: string}>} walkthroughs
 * @returns {string} one line per walkthrough, or a helpful message when there are none
 */
export function formatWalkthroughList(walkthroughs) {
  if (walkthroughs.length === 0) return 'No walkthroughs found in config/walkthroughs/';

  const lines = walkthroughs.map(w =>
    w.description ? `  ${w.name.padEnd(28)} ${w.description}` : `  ${w.name}`,
  );

  return ['Walkthroughs:', ...lines].join('\n');
}

/**
 * Resolves a walkthrough name, prompting interactively if not given.
 * @param {?string} explicitName - value of the -n/--name CLI flag, if given
 * @throws {Error} if no walkthroughs exist to choose from
 * @returns {Promise<string>} the resolved walkthrough name
 */
async function selectWalkthroughName(explicitName) {
  if (explicitName) return explicitName;

  const walkthroughs = await WalkthroughManager.list();
  if (walkthroughs.length === 0) {
    throw new Error('No walkthroughs found in config/walkthroughs/');
  }

  const choices = walkthroughs.map(w => ({
    name: w.description ? `${w.name} (${w.description})` : w.name,
    value: w.name,
  }));
  return Prompts.select('Select walkthrough:', choices);
}

const walkthrough = program.command('walkthrough').description('Full-screen TUI demo walkthroughs');

walkthrough
  .command('list')
  .description('List available walkthroughs')
  .action(async () => {
    console.log(formatWalkthroughList(await WalkthroughManager.list()));
  });

walkthrough
  .command('run')
  .description('Run a walkthrough full-screen')
  .option('-n, --name <name>', 'Walkthrough name')
  .option('--context <name>', 'kubectl context to use')
  .action(async options => {
    applyContextOption(options);
    try {
      const name = await selectWalkthroughName(options.name);
      await runWalkthrough(name);
    } catch (error) {
      Logger.error(error.message);
      process.exitCode = 1;
    }
  });

walkthrough
  .command('clean')
  .description('Remove everything a walkthrough applied')
  .option('-n, --name <name>', 'Walkthrough name')
  .option('--context <name>', 'kubectl context to use')
  .option('-f, --force', 'Force removal of everything, including resources skipped by default')
  .action(async options => {
    applyContextOption(options);
    try {
      const name = await selectWalkthroughName(options.name);
      await cleanWalkthrough(name, { force: options.force });
    } catch (error) {
      Logger.error(error.message);
      process.exitCode = 1;
    }
  });

const runbook = program.command('runbook').description('Customer-facing runbook generation');

runbook
  .command('generate')
  .description('Generate a Markdown (and HTML) runbook for selected addons/use cases/walkthroughs')
  .option('-o, --output <path>', 'Output directory', '.')
  .option('--no-html', 'Skip HTML output; Markdown only')
  .action(async options => {
    try {
      const selection = await RunbookPicker.prompt();
      const builder = new RunbookBuilder(selection);
      const markdown = await builder.build();
      await writeFile(join(options.output, 'runbook.md'), markdown, 'utf8');
      Logger.success(`Wrote ${join(options.output, 'runbook.md')}`);
      if (options.html) {
        const html = new HtmlRenderer().render(markdown, selection);
        await writeFile(join(options.output, 'runbook.html'), html, 'utf8');
        Logger.success(`Wrote ${join(options.output, 'runbook.html')}`);
      }
    } catch (error) {
      Logger.error(error.message);
      process.exitCode = 1;
    }
  });

// Guard against running the CLI when this module is imported (e.g. by tests)
// rather than executed directly.
if (import.meta.main) {
  program.parseAsync().catch(error => {
    Logger.error(error.message);
    process.exitCode = 1;
  });
}
