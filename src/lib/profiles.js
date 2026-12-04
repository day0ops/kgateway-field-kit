import { readdir, readFile } from 'fs/promises';
import { existsSync } from 'node:fs';
import { join, basename } from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import yaml from 'js-yaml';
import { Prompts } from './prompts.js';
import { EnvironmentManager } from './environment.js';
import { ProfileSchema } from './profile-schema.js';
import { InfraStateManager } from './infra-state.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');

/** Discovers, loads and interactively selects installation Profiles. */
export class ProfileManager {
  static PROFILES_DIR = join(PROJECT_ROOT, 'config/profiles');

  /**
   * Lists profiles found under config/profiles.
   * @param {string} [root] - project root to search under; defaults to this project's root
   * @returns {Promise<Array<{name: string, file: string, description: string}>>}
   */
  static async list(root) {
    const dir = root ? join(root, 'config', 'profiles') : this.PROFILES_DIR;
    if (!existsSync(dir)) return [];

    const files = await readdir(dir);
    const yamlFiles = files.filter(f => f.endsWith('.yaml'));
    const profiles = [];

    for (const file of yamlFiles) {
      const name = basename(file, '.yaml');
      const filePath = join(dir, file);
      let description = '';

      try {
        const content = await readFile(filePath, 'utf8');
        const profile = yaml.load(content);
        description = ProfileSchema.getDescription(profile) || '';
      } catch {
        // keep empty description
      }

      profiles.push({ name, file: filePath, description });
    }

    return profiles.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Loads a Profile document, resolving its environment/infra templates if `spec.environment` is set.
   * @returns {Promise<object>} the resolved profile spec, with `helmValues` and `infra` always present
   */
  static async load(profilePath) {
    const content = await readFile(profilePath, 'utf8');
    const raw = yaml.load(content);
    let profile = ProfileSchema.normalize(raw, profilePath);

    if (profile.environment) {
      const environment = await EnvironmentManager.load(profile.environment);
      const infraState = profile.infra ? await InfraStateManager.load(profile.infra) : null;
      profile = EnvironmentManager.resolveAllTemplates(profile, environment, infraState);
    }

    return {
      ...profile,
      helmValues: profile.helmValues || {},
      infra: profile.infra || null,
    };
  }

  /**
   * Prompts the user to pick an installation profile from config/profiles.
   * @throws {Error} if no profiles are found
   * @returns {Promise<{name: string, file: string}>}
   */
  static async select(defaultProfile = null) {
    const profiles = await this.list();

    if (profiles.length === 0) {
      throw new Error('No profiles found in config/profiles/');
    }

    const choices = profiles.map(profile => ({
      name: profile.description ? `${profile.name} - ${profile.description}` : profile.name,
      value: profile.name,
    }));

    const selectedName = await Prompts.select(
      'Select installation profile:',
      choices,
      defaultProfile,
    );
    const profile = profiles.find(p => p.name === selectedName);

    return { name: profile.name, file: profile.file };
  }
}
