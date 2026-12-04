import { readdir, readFile } from 'fs/promises';
import { existsSync } from 'node:fs';
import { join, basename, dirname } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';
import { WalkthroughSchema } from './walkthrough-schema.js';
import { EnvironmentManager } from './environment.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');

/** Discovers and loads Walkthrough documents. */
export class WalkthroughManager {
  static WALKTHROUGHS_DIR = join(PROJECT_ROOT, 'config/walkthroughs');

  /**
   * Lists walkthroughs found under config/walkthroughs.
   * @param {string} [root] - project root to search under; defaults to this project's root
   * @returns {Promise<Array<{name: string, file: string, description: string}>>}
   */
  static async list(root) {
    const dir = root ? join(root, 'config', 'walkthroughs') : this.WALKTHROUGHS_DIR;
    if (!existsSync(dir)) return [];

    const files = await readdir(dir);
    const yamlFiles = files.filter(f => f.endsWith('.yaml'));
    const walkthroughs = [];

    for (const file of yamlFiles) {
      const name = basename(file, '.yaml');
      const filePath = join(dir, file);
      let description = '';

      try {
        const content = await readFile(filePath, 'utf8');
        const doc = yaml.load(content);
        description = WalkthroughSchema.getDescription(doc) || '';
      } catch {
        // keep empty description
      }

      walkthroughs.push({ name, file: filePath, description });
    }

    return walkthroughs.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Loads a Walkthrough document, resolving its environment's templates if `spec.environment` is set.
   * @returns {Promise<object>} the resolved walkthrough spec, with `screens`, `credentials`, and
   *   `preProvision` always present
   */
  static async load(walkthroughFile) {
    const content = await readFile(walkthroughFile, 'utf8');
    const raw = yaml.load(content);
    let walkthrough = WalkthroughSchema.normalize(raw, walkthroughFile);

    if (walkthrough.environment) {
      const environment = await EnvironmentManager.load(walkthrough.environment);
      walkthrough = EnvironmentManager.resolveAllTemplates(walkthrough, environment, null);
    }

    return {
      ...walkthrough,
      screens: walkthrough.screens || [],
      credentials: walkthrough.credentials || {},
      preProvision: walkthrough.preProvision || [],
    };
  }
}
