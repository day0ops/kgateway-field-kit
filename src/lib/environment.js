import { readdir, readFile } from 'fs/promises';
import { join, basename, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';
import yaml from 'js-yaml';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');

/** Loads and validates Environment documents, and resolves `{{env.*}}`/`{{infra.*}}` templates against them. */
export class EnvironmentManager {
  static ENVIRONMENTS_DIR = join(PROJECT_ROOT, 'config/environments');

  /**
   * Lists environments found under config/environments.
   * @param {string} [root] - project root to search under; defaults to this project's root
   * @returns {Promise<Array<{name: string, file: string, description: string}>>}
   */
  static async list(root) {
    const dir = root ? join(root, 'config', 'environments') : this.ENVIRONMENTS_DIR;
    if (!existsSync(dir)) return [];
    const files = await readdir(dir);
    const yamlFiles = files.filter(f => f.endsWith('.yaml'));
    const environments = [];
    for (const file of yamlFiles) {
      const name = basename(file, '.yaml');
      const filePath = join(dir, file);
      try {
        const content = await readFile(filePath, 'utf8');
        const env = yaml.load(content);
        environments.push({ name, file: filePath, description: env.metadata?.description || '' });
      } catch {
        environments.push({ name, file: filePath, description: '' });
      }
    }
    return environments.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Loads and validates an Environment document by name.
   * @throws {Error} if the file is missing or fails validation
   */
  static async load(name) {
    const filePath = join(this.ENVIRONMENTS_DIR, `${name}.yaml`);
    if (!existsSync(filePath)) {
      throw new Error(`Environment '${name}' not found at ${filePath}`);
    }
    const content = await readFile(filePath, 'utf8');
    const env = yaml.load(content);
    this.validate(env, name);
    return env;
  }

  /**
   * Validates an Environment document's required fields.
   * @throws {Error} describing the first validation failure found
   */
  static validate(env, name) {
    if (!env.apiVersion || env.apiVersion !== 'kgateway.demo/v1') {
      throw new Error(`Environment '${name}' has invalid apiVersion (expected 'kgateway.demo/v1')`);
    }
    if (!env.kind || env.kind !== 'Environment') {
      throw new Error(`Environment '${name}' has invalid kind (expected 'Environment')`);
    }
    if (!env.metadata?.name) {
      throw new Error(`Environment '${name}' missing metadata.name`);
    }
    if (!env.spec) {
      throw new Error(`Environment '${name}' missing spec`);
    }
    if (!env.spec.domains || typeof env.spec.domains !== 'object') {
      throw new Error(`Environment '${name}' missing spec.domains`);
    }
    if (env.spec.dns) {
      const dns = env.spec.dns;
      const validProviders = ['route53', 'azure-dns', 'cloud-dns', 'cloudflare'];
      if (!validProviders.includes(dns.provider)) {
        throw new Error(
          `Environment '${name}' has invalid DNS provider '${dns.provider}' (expected: ${validProviders.join(', ')})`,
        );
      }
      if (!dns.parentZone?.domain) {
        throw new Error(`Environment '${name}' missing dns.parentZone.domain`);
      }
      if (!dns.childZone) {
        throw new Error(`Environment '${name}' missing dns.childZone`);
      }
    }
  }

  /** @returns {Promise<boolean>} whether an environment file with this name exists */
  static async exists(name) {
    const filePath = join(this.ENVIRONMENTS_DIR, `${name}.yaml`);
    return existsSync(filePath);
  }

  /**
   * Resolves `{{env.path}}` and `{{infra.path}}` placeholders in a string against the
   * environment spec and (optionally) infra state. A string that is nothing but a single
   * placeholder resolves to the raw value (which may be an object or array), not a
   * stringified copy.
   * @throws {Error} if a referenced path has no value
   */
  static resolveTemplate(template, env, infraState = null) {
    if (typeof template !== 'string') return template;

    const lookup = path => {
      const value = this.getNestedValue(env.spec, path);
      if (value === undefined) {
        throw new Error(
          `Template variable '{{env.${path}}}' not found in environment '${env.metadata.name}'`,
        );
      }
      return value;
    };

    const infraClusters = Object.fromEntries(
      (infraState?.status?.clusters || []).map(c => [c.name, c]),
    );
    const infraLookup = path => {
      const value = this.getNestedValue({ clusters: infraClusters }, path);
      if (value === undefined) {
        throw new Error(`Template variable '{{infra.${path}}}' not found in infra state`);
      }
      return value;
    };

    const soleMatch = template.match(/^\{\{(env|infra)\.([^}]+)\}\}$/);
    if (soleMatch) {
      return soleMatch[1] === 'env' ? lookup(soleMatch[2]) : infraLookup(soleMatch[2]);
    }

    return template.replace(/\{\{(env|infra)\.([^}]+)\}\}/g, (_match, ns, path) =>
      ns === 'env' ? lookup(path) : infraLookup(path),
    );
  }

  /** @returns {*} the value at a dot-separated path within obj, or undefined if any segment is missing */
  static getNestedValue(obj, path) {
    const parts = path.split('.');
    let current = obj;
    for (const part of parts) {
      if (current === null || current === undefined) return undefined;
      current = current[part];
    }
    return current;
  }

  /** Recursively resolves `{{env.*}}`/`{{infra.*}}` templates throughout a value (string, array, or object). */
  static resolveAllTemplates(obj, env, infraState = null) {
    if (typeof obj === 'string') return this.resolveTemplate(obj, env, infraState);
    if (Array.isArray(obj)) {
      return obj.map(item => this.resolveAllTemplates(item, env, infraState));
    }
    if (obj !== null && typeof obj === 'object') {
      const result = {};
      for (const [key, value] of Object.entries(obj)) {
        result[key] = this.resolveAllTemplates(value, env, infraState);
      }
      return result;
    }
    return obj;
  }

  /**
   * Replaces all leaf values in spec.domains, spec.images, the identity-revealing parts of
   * spec.dns, and spec.acme.email, spec.aws.region and spec.gitops.repoURL with ${PATH}
   * placeholders for runbook generation. Returns the
   * genericized env and a mapping of placeholders to their original values.
   * @param {object} env - loaded Environment document
   * @returns {{genericized: object, mapping: Array<{placeholder: string, value: string, path: string}>}}
   */
  static genericizeForRunbook(env) {
    const clone = structuredClone(env);
    const mapping = [];

    if (clone.spec?.domains) {
      genericizeTree(clone.spec.domains, 'domains', mapping);
    }

    if (clone.spec?.images) {
      genericizeTree(clone.spec.images, 'images', mapping);
    }

    if (clone.spec?.dns) {
      const dns = clone.spec.dns;
      // provider is a selection enum (cloudflare/route53/...), not an identity-revealing
      // value, and is never templated from the Environment - left untouched.
      if (dns.parentZone) {
        genericizeTree(dns.parentZone, 'dns.parentZone', mapping);
      }
      if (typeof dns.childZone === 'string') {
        genericizeLeaf(dns, 'childZone', 'dns.childZone', mapping);
      }
      if (typeof dns.txtOwnerId === 'string') {
        genericizeLeaf(dns, 'txtOwnerId', 'dns.txtOwnerId', mapping);
      }
    }

    // Owned by whoever maintains the environment file; a runbook handed to someone else must not
    // carry them.
    for (const [section, key] of [
      ['acme', 'email'],
      ['aws', 'region'],
      ['gitops', 'repoURL'],
    ]) {
      if (typeof clone.spec?.[section]?.[key] === 'string') {
        genericizeLeaf(clone.spec[section], key, `${section}.${key}`, mapping);
      }
    }

    return { genericized: clone, mapping };
  }

  /**
   * Infra-state counterpart of `genericizeForRunbook`: replaces every string leaf of each
   * provisioned cluster (context, cluster name, kubeconfig path, IAM role ARNs, network details)
   * with an `${INFRA_CLUSTERS_<NAME>_...}` placeholder. Each cluster's `name` stays literal - it's
   * the SE-chosen alias `{{infra.clusters.<name>.*}}` templates look clusters up by.
   * @param {?object} infraState - loaded infra `state.yaml` (`InfraStateManager.load`), or null
   * @returns {{genericized: ?object, mapping: Array<{placeholder: string, value: string, path: string}>}}
   */
  static genericizeInfraStateForRunbook(infraState) {
    if (!infraState) return { genericized: null, mapping: [] };

    const clone = structuredClone(infraState);
    const mapping = [];
    for (const cluster of clone.status?.clusters || []) {
      const { name, ...rest } = cluster;
      genericizeTree(rest, `infra.clusters.${name}`, mapping);
      Object.assign(cluster, rest);
    }

    return { genericized: clone, mapping };
  }
}

/** Replaces `tree[key]` with a placeholder derived from `path`, recording the original in `mapping`. */
function genericizeLeaf(tree, key, path, mapping) {
  const placeholder = `\${${path.toUpperCase().replace(/[.-]/g, '_')}}`;
  mapping.push({ placeholder, value: tree[key], path });
  tree[key] = placeholder;
}

/** Genericizes every string leaf under a plain-object tree in place; arrays and non-strings are left as-is. */
function genericizeTree(tree, prefix, mapping) {
  if (tree === null || typeof tree !== 'object' || Array.isArray(tree)) {
    return;
  }

  for (const [key, value] of Object.entries(tree)) {
    const currentPath = prefix ? `${prefix}.${key}` : key;

    if (typeof value === 'string') {
      genericizeLeaf(tree, key, currentPath, mapping);
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      genericizeTree(value, currentPath, mapping);
    }
  }
}
