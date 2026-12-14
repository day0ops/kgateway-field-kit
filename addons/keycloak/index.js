import { Feature } from '../../src/lib/feature.js';
import { KubernetesHelper } from '../../src/lib/common.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';
import { readFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const CONFIG_DIR = join(__dirname, 'config');

const KEYCLOAK_IMAGE_DEFAULT =
  'australia-southeast1-docker.pkg.dev/field-engineering-apac/kasunt/keycloak:26.8.2';
const POSTGRES_VERSION_DEFAULT = '18.7-alpine';
const KEYCLOAK_GATEWAY_NAME = 'keycloak-gateway';

/**
 * Installs a bare Keycloak + Postgres platform instance (dev-mode, ClusterIP). No
 * realm/client/user content - sub-project C's auth use case adds that. When
 * `config.hostname` is set, fronts Keycloak through its own TLS Gateway so the
 * presenter's browser can reach the hosted login page for the OIDC loopback flow.
 */
export class KeycloakFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.namespace = config.namespace || 'keycloak';
    this.keycloakImage = config.keycloakImage || KEYCLOAK_IMAGE_DEFAULT;
    this.postgresVersion = config.postgresVersion || POSTGRES_VERSION_DEFAULT;
    this.hostname = config.hostname;
    this.adminUsername = process.env.KEYCLOAK_ADMIN_USERNAME;
    this.adminPassword = process.env.KEYCLOAK_ADMIN_PASSWORD;
    this.postgresUser = process.env.KEYCLOAK_POSTGRES_USER;
    this.postgresPassword = process.env.KEYCLOAK_POSTGRES_PASSWORD;
  }

  /** @throws {Error} listing every missing required environment variable */
  validate() {
    const missing = [
      !this.adminUsername && 'KEYCLOAK_ADMIN_USERNAME',
      !this.adminPassword && 'KEYCLOAK_ADMIN_PASSWORD',
      !this.postgresUser && 'KEYCLOAK_POSTGRES_USER',
      !this.postgresPassword && 'KEYCLOAK_POSTGRES_PASSWORD',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new Error(
        `Keycloak requires the following environment variable(s) to be set: ${missing.join(', ')}.`,
      );
    }
    return true;
  }

  /** @returns {object} values substituted into the `{{VAR}}` placeholders of this addon's manifest templates */
  templateVars() {
    return {
      NAMESPACE: this.namespace,
      POSTGRES_USER: this.postgresUser,
      POSTGRES_PASSWORD: this.postgresPassword,
      POSTGRES_VERSION: this.postgresVersion,
      ADMIN_USERNAME: this.adminUsername,
      ADMIN_PASSWORD: this.adminPassword,
      KEYCLOAK_IMAGE: this.keycloakImage,
      // kgateway terminates TLS and forwards plain HTTP to Keycloak, so without a fixed
      // hostname Keycloak would stamp its own requests' http:// scheme into the `iss` claim
      // of every token it issues, mismatching auth-jwt-policy's https:// issuer. A blank
      // value is a no-op for Keycloak (env vars resolving empty are treated as unset).
      KC_HOSTNAME: this.hostname ? `https://${this.hostname}` : '',
    };
  }

  /**
   * Renders a manifest template from this addon's own `config/` directory (not the
   * `Feature` base class's `applyYamlFile()`, which is hardcoded to `features/`) and
   * applies each of its documents to the cluster.
   * @throws {Error} if the template references an unknown `{{VAR}}` placeholder
   */
  async applyTemplate(filename) {
    const raw = await readFile(join(CONFIG_DIR, filename), 'utf8');
    const vars = this.templateVars();
    const rendered = raw.replace(/\{\{(\w+)\}\}/g, (_, key) => {
      if (vars[key] === undefined)
        throw new Error(`Unknown template variable: {{${key}}} in ${filename}`);
      return vars[key];
    });
    const docs = yaml.loadAll(rendered).filter(Boolean);
    for (const doc of docs) {
      await this.applyResource(doc);
    }
  }

  /** Builds the HTTPRoute fronting the Keycloak Service (plain HTTP, kgateway terminates TLS). */
  buildHttpRoute(gatewayRef) {
    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'keycloak', namespace: this.namespace },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        hostnames: this.hostname ? [this.hostname] : undefined,
        rules: [{ backendRefs: [{ name: 'keycloak', namespace: this.namespace, port: 8080 }] }],
      },
    };
  }

  async deploy() {
    this.log('Installing Keycloak (bare platform, manifest-based)...', 'info');

    await KubernetesHelper.ensureNamespace(this.namespace, this.spinner);
    await this.applyTemplate('postgres.yaml');
    await KubernetesHelper.waitForDeployment(this.namespace, 'postgres', 180, this.spinner);
    await this.applyTemplate('keycloak.yaml');
    await KubernetesHelper.waitForDeployment(this.namespace, 'keycloak', 300, this.spinner);

    if (this.hostname) {
      await DedicatedGateway.install({
        name: KEYCLOAK_GATEWAY_NAME,
        namespace: this.namespace,
        hostname: this.hostname,
        label: 'Keycloak',
        spinner: this.spinner,
      });
      await this.applyResource(
        this.buildHttpRoute({ name: KEYCLOAK_GATEWAY_NAME, namespace: this.namespace }),
      );
    }

    this.log('Keycloak installed successfully', 'success');
  }

  async cleanup() {
    this.log('Cleaning up Keycloak...', 'info');
    await KubernetesHelper.kubectl(
      ['delete', 'namespace', this.namespace, '--ignore-not-found=true'],
      {
        ignoreError: true,
      },
    );
    this.log('Keycloak cleaned up', 'success');
  }
}
