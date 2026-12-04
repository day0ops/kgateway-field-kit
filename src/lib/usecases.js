import { readdir, readFile } from 'fs/promises';
import { existsSync } from 'node:fs';
import { join, basename } from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import yaml from 'js-yaml';
import '../../features/index.js';
import { UseCaseSchema } from './usecase-schema.js';
import { EnvironmentManager } from './environment.js';
import { FeatureManager } from './feature.js';
import { ArgoCdStatus } from './argocd-status.js';
import { Logger, KubernetesHelper } from './common.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');
const SKYGATE_GATEWAY_NAME = 'skygate-gateway';
const KGATEWAY_NAMESPACE = process.env.KGATEWAY_NAMESPACE || 'kgateway-system';

/** Discovers and loads UseCase documents. */
export class UseCaseManager {
  static USECASES_DIR = join(PROJECT_ROOT, 'config/usecases');

  /**
   * Lists use cases found under config/usecases.
   * @param {string} [root] - project root to search under; defaults to this project's root
   * @returns {Promise<Array<{name: string, file: string, description: string}>>}
   */
  static async list(root) {
    const dir = root ? join(root, 'config', 'usecases') : this.USECASES_DIR;
    if (!existsSync(dir)) return [];

    const files = await readdir(dir);
    const yamlFiles = files.filter(f => f.endsWith('.yaml'));
    const useCases = [];

    for (const file of yamlFiles) {
      const name = basename(file, '.yaml');
      const filePath = join(dir, file);
      let description = '';

      try {
        const content = await readFile(filePath, 'utf8');
        const doc = yaml.load(content);
        description = UseCaseSchema.getDescription(doc) || '';
      } catch {
        // keep empty description
      }

      useCases.push({ name, file: filePath, description });
    }

    return useCases.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Loads a UseCase document, resolving its environment's templates if `spec.environment` is set.
   * @returns {Promise<object>} the resolved use-case spec, with `features` always present
   */
  static async load(useCaseFile) {
    const content = await readFile(useCaseFile, 'utf8');
    const raw = yaml.load(content);
    let useCase = UseCaseSchema.normalize(raw, useCaseFile);

    if (useCase.environment) {
      const environment = await EnvironmentManager.load(useCase.environment);
      useCase = EnvironmentManager.resolveAllTemplates(useCase, environment, null);
    }

    return { ...useCase, features: useCase.features || [] };
  }
}

/**
 * Renders, deploys, cleans up, and reports status for use cases. Applies directly to the
 * cluster by default; a use case opts into GitOps/ArgoCD instead via `spec.gitops: true`.
 */
export class UseCaseDeployer {
  /**
   * Renders every GitOps-managed feature (i.e. not `direct: true` or `postSync: true`) in a use
   * case to YAML via the Feature dry-run mechanism. Those features (e.g. Keycloak realm bootstrap)
   * have no committable YAML representation at all and are never included here - see
   * `deployDirectFeatures` and `deployPostSyncFeatures`.
   * @returns {Promise<Array<{filename: string, yaml: string}>>} one entry per feature instance
   */
  static async renderUseCase(name, useCase) {
    const rendered = [];

    // FeatureManager.gatewayRef is process-local, in-memory state that installProxy() sets
    // during `kgwfk base install` - `kgwfk usecase deploy` runs as its own, separate CLI
    // invocation that never calls installProxy(), so without this it would silently fall
    // back to the default kgw-gateway ref instead of the dedicated skygate-gateway every
    // use case's routes are actually meant to attach to.
    FeatureManager.setGatewayRef({ name: SKYGATE_GATEWAY_NAME, namespace: KGATEWAY_NAMESPACE });

    for (const feature of useCase.features || []) {
      if (feature.direct || feature.postSync) continue;

      const instanceName = feature.instanceName || feature.name;
      // instanceName is threaded into config, not just used for the output filename -
      // it's the only way a Feature can tell its instances apart, since FeatureManager.deploy
      // always constructs it with the registered name (e.g. "skygate"), never the instanceName.
      const config = { namespace: name, instanceName, ...(feature.config || {}) };
      const docs = await FeatureManager.deploy(feature.name, config, { dryRun: true });

      if (!docs || docs.length === 0) continue;
      rendered.push({ filename: `${instanceName}.yaml`, yaml: docs.join('---\n') });
    }

    return rendered;
  }

  /** Applies every non-`direct`/non-`postSync` feature live, in declared order (direct-apply mode). */
  static async deployRenderedFeatures(name, useCase) {
    // Matches renderUseCase's own call - see its comment for why this is required every time,
    // not just once at `base install`: `usecase deploy` runs as its own CLI invocation, which
    // never calls installProxy(), so without this every route would attach to the default
    // kgw-gateway ref instead of the dedicated skygate-gateway these routes are meant for.
    FeatureManager.setGatewayRef({ name: SKYGATE_GATEWAY_NAME, namespace: KGATEWAY_NAMESPACE });
    for (const feature of useCase.features || []) {
      if (feature.direct || feature.postSync) continue;
      const instanceName = feature.instanceName || feature.name;
      const config = { namespace: name, instanceName, ...(feature.config || {}) };
      await FeatureManager.deploy(feature.name, config, {});
    }
  }

  /** Cleans up every non-`direct`/non-`postSync` feature live, in reverse declared order (direct-apply mode). */
  static async cleanupRenderedFeatures(name, useCase, force = false) {
    FeatureManager.setGatewayRef({ name: SKYGATE_GATEWAY_NAME, namespace: KGATEWAY_NAMESPACE });
    const features = (useCase.features || []).filter(f => !f.direct && !f.postSync);
    for (const feature of [...features].reverse()) {
      const instanceName = feature.instanceName || feature.name;
      const config = { namespace: name, instanceName, ...(feature.config || {}), force };
      await FeatureManager.cleanup(feature.name, config);
    }
  }

  /**
   * Runs every `direct: true` feature's `deploy()` immediately against the live cluster, ahead
   * of the use case's other features (whether those apply directly or via GitOps) - used for
   * side effects with no K8s-resource representation, like driving Keycloak's Admin API to
   * bootstrap a realm before a JWT policy references it.
   */
  static async deployDirectFeatures(name, useCase) {
    for (const feature of useCase.features || []) {
      if (!feature.direct) continue;
      const instanceName = feature.instanceName || feature.name;
      const config = { namespace: name, instanceName, ...(feature.config || {}) };
      await FeatureManager.deploy(feature.name, config, {});
    }
  }

  /** Runs every `direct: true` feature's `cleanup()` immediately against the live cluster. */
  static async cleanupDirectFeatures(name, useCase, force = false) {
    for (const feature of useCase.features || []) {
      if (!feature.direct) continue;
      const instanceName = feature.instanceName || feature.name;
      const config = { namespace: name, instanceName, ...(feature.config || {}), force };
      await FeatureManager.cleanup(feature.name, config);
    }
  }

  /**
   * Runs every `postSync: true` feature's `deploy()` live against the cluster, after the rest of
   * the use case's features are up (ArgoCD-healthy in GitOps mode, or the readiness wait in
   * direct-apply mode) - unlike `direct: true` features (which run first), these can depend on
   * the use case's other resources (e.g. ApiProducts) already existing.
   */
  static async deployPostSyncFeatures(name, useCase) {
    for (const feature of useCase.features || []) {
      if (!feature.postSync) continue;
      const instanceName = feature.instanceName || feature.name;
      const config = { namespace: name, instanceName, ...(feature.config || {}) };
      await FeatureManager.deploy(feature.name, config, {});
    }
  }

  /** Runs every `postSync: true` feature's `cleanup()` live against the cluster. */
  static async cleanupPostSyncFeatures(name, useCase, force = false) {
    for (const feature of useCase.features || []) {
      if (!feature.postSync) continue;
      const instanceName = feature.instanceName || feature.name;
      const config = { namespace: name, instanceName, ...(feature.config || {}), force };
      await FeatureManager.cleanup(feature.name, config);
    }
  }

  /**
   * Loads the named use case. When `spec.gitops` is set, also resolves its spec.environment's
   * spec.gitops configuration; direct-apply use cases need neither.
   * @returns {Promise<{useCase: object, gitops: ?object}>}
   */
  static async resolve(name) {
    const useCases = await UseCaseManager.list();
    const match = useCases.find(u => u.name === name);
    if (!match) {
      throw new Error(`Use case '${name}' not found. Run: kgwfk usecase list`);
    }

    const useCase = await UseCaseManager.load(match.file);

    let gitops = null;
    if (useCase.gitops) {
      if (!useCase.environment) {
        throw new Error(
          `Use case '${name}' has no spec.environment set - cannot resolve its GitOps repo`,
        );
      }
      const environment = await EnvironmentManager.load(useCase.environment);
      if (!environment.spec.gitops) {
        throw new Error(`Environment '${useCase.environment}' has no spec.gitops configured`);
      }
      gitops = environment.spec.gitops;
    }

    return { useCase, gitops };
  }

  /**
   * Runs any `direct: true` features live, then either renders the rest and commits them via the
   * `gitops-sync` feature (when `spec.gitops` is set) or applies them directly to the cluster.
   * Direct features run first so anything a later feature references (e.g. a bootstrapped
   * realm's issuer URL) already exists by the time it's needed.
   */
  static async deploy(name, { timeout = 300, runTests = true } = {}) {
    const { useCase, gitops } = await this.resolve(name);

    await this.deployDirectFeatures(name, useCase);

    if (useCase.gitops) {
      Logger.info(`Rendering use case '${name}'...`);
      const rendered = await this.renderUseCase(name, useCase);
      if (rendered.length === 0) {
        Logger.warn(`Use case '${name}' rendered no GitOps-managed resources - nothing to commit`);
        return;
      }
      await FeatureManager.deploy(
        'gitops-sync',
        { useCaseName: name, renderedDocs: rendered, ...gitops, timeout },
        {},
      );
    } else {
      await this.deployRenderedFeatures(name, useCase);
      await KubernetesHelper.waitForDeploymentsAvailable(name, timeout);
    }

    if (runTests) {
      await this.runSmokeTests(name, useCase);
    }

    await this.deployPostSyncFeatures(name, useCase);
  }

  /**
   * Hits each feature's resolved hostname over HTTPS as a basic "did the deploy actually
   * work" signal - not a full verification. A non-5xx response is a pass; a 5xx or a
   * connection failure is a fail. Throws if any host failed, so the CLI reports a non-zero
   * exit code without undoing the deploy (its resources are already live and reported ready).
   */
  static async runSmokeTests(name, useCase) {
    const hostnames = [
      ...new Set(
        (useCase.features || [])
          .map(feature => feature.config?.hostname)
          .filter(hostname => typeof hostname === 'string' && hostname.length > 0),
      ),
    ];

    if (hostnames.length === 0) {
      Logger.info(`Use case '${name}' declares no feature hostnames - skipping smoke tests`);
      return;
    }

    Logger.info(`Running smoke tests for use case '${name}'...`);
    const results = await Promise.all(
      hostnames.map(async hostname => {
        try {
          const response = await fetch(`https://${hostname}/`);
          return { hostname, passed: response.status < 500, status: response.status };
        } catch (error) {
          return { hostname, passed: false, error: error.message };
        }
      }),
    );

    for (const result of results) {
      if (result.passed) {
        Logger.success(`  ${result.hostname} - OK (${result.status})`);
      } else {
        Logger.error(
          result.error
            ? `  ${result.hostname} - unreachable (${result.error})`
            : `  ${result.hostname} - ${result.status}`,
        );
      }
    }

    const failed = results.filter(result => !result.passed);
    if (failed.length > 0) {
      throw new Error(
        `Use case '${name}' failed ${failed.length} of ${results.length} smoke test(s)`,
      );
    }

    Logger.success(`Use case '${name}' passed all ${results.length} smoke test(s)`);
  }

  /**
   * Removes a use case's deployed resources - either via `gitops-sync`'s cleanup (ArgoCD prunes
   * them) or by cleaning up each rendered feature directly - then cleans up any `direct: true`/
   * `postSync: true` features live (e.g. removing a bootstrapped Keycloak realm). `force: false`
   * (the default) leaves resources that are costly/slow to re-provision in place (e.g. a
   * dedicated Gateway's real ACME-issued Certificate); `force: true` removes everything.
   */
  static async clean(name, { force = false } = {}) {
    const { useCase, gitops } = await this.resolve(name);

    if (useCase.gitops) {
      await FeatureManager.cleanup('gitops-sync', { useCaseName: name, ...gitops });
    } else {
      await this.cleanupRenderedFeatures(name, useCase, force);
    }

    await this.cleanupDirectFeatures(name, useCase, force);
    await this.cleanupPostSyncFeatures(name, useCase, force);

    Logger.success(
      useCase.gitops
        ? `Use case '${name}' removed - ArgoCD will prune its resources`
        : `Use case '${name}' removed`,
    );
  }

  /** Reports a use case's deploy status: live ArgoCD sync/health when GitOps-managed, otherwise a direct-apply note. */
  static async status(name) {
    const { useCase } = await this.resolve(name);

    if (!useCase.gitops) {
      Logger.info(
        `Use case '${name}' is applied directly - no separate sync status; it is live once 'kgwfk usecase deploy' completes.`,
      );
      return;
    }

    const { sync, health } = await ArgoCdStatus.getStatus(name);
    if (!sync) {
      Logger.info(
        `Use case '${name}' has no Application yet (not deployed, or ArgoCD hasn't picked it up)`,
      );
      return;
    }

    Logger.info(`Use case '${name}': sync=${sync}, health=${health}`);
  }
}
