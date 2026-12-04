import { Logger, KubernetesHelper, SpinnerLogger } from './common.js';
import { ProfileManager } from './profiles.js';
import { FeatureManager } from './feature.js';
import { DedicatedGateway } from './dedicated-gateway.js';
import { writeFile, unlink } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import yaml from 'js-yaml';

const KGATEWAY_NAMESPACE = process.env.KGATEWAY_NAMESPACE || 'kgateway-system';
const KGATEWAY_VERSION = process.env.KGATEWAY_VERSION || '2.4.0';
const GATEWAY_API_VERSION = process.env.GATEWAY_API_VERSION || 'v1.6.1';
const KGATEWAY_OCI_REGISTRY = 'oci://us-docker.pkg.dev/solo-public/enterprise-kgateway/charts';
const KGATEWAY_RELEASE = 'enterprise-kgateway';
const KGATEWAY_CRDS_RELEASE = 'enterprise-kgateway-crds';
const KGATEWAY_CHART = 'enterprise-kgateway';
const KGATEWAY_CRDS_CHART = 'enterprise-kgateway-crds';
const KGATEWAY_GATEWAY_NAME = 'kgw-gateway';
const KGATEWAY_GATEWAY_CLASS = 'enterprise-kgateway';
const SKYGATE_GATEWAY_NAME = 'skygate-gateway';
const INSTALL_STATE_CONFIGMAP = 'kgw-install-state';
const SHARED_EXTENSIONS_PARAMETERS_NAME = 'kgw-shared-extensions';

/**
 * Manages Kgateway installation: licenses, version resolution, and CRDs installation.
 */
export class KgatewayManager {
  /**
   * Loads a profile from disk.
   * @param {string} profileFile - path to profile YAML file
   * @returns {Promise<object>} the loaded profile
   */
  static async loadProfile(profileFile) {
    return ProfileManager.load(profileFile);
  }

  /**
   * Verifies that ENTERPRISE_KGATEWAY_LICENSE environment variable is set.
   * @throws {Error} if the license env var is not set
   */
  static checkLicenseKey() {
    if (!process.env.ENTERPRISE_KGATEWAY_LICENSE) {
      throw new Error(
        'ENTERPRISE_KGATEWAY_LICENSE environment variable is required for Solo Enterprise for kgateway installation.\n' +
          'Please set it before running the installation:\n' +
          '  export ENTERPRISE_KGATEWAY_LICENSE="your-license-key"',
      );
    }
  }

  /**
   * Appends license key to Helm arguments if the env var is set.
   * @param {string[]} helmArgs - array to append license args to
   */
  static addLicenseKeyToHelmArgs(helmArgs) {
    if (process.env.ENTERPRISE_KGATEWAY_LICENSE) {
      helmArgs.push(
        '--set-string',
        `licensing.licenseKey=${process.env.ENTERPRISE_KGATEWAY_LICENSE}`,
      );
    }
  }

  /**
   * Resolves Kgateway and Gateway API version/registry, falling back to defaults or profile values.
   * @param {?object} profile - profile object with optional kgateway/gatewayApi/kgatewayCrds config
   * @returns {object} resolved config: version, ociRegistry, chartName, gatewayApiVersion, gatewayApiChannel, crdsVersion, crdsOciRegistry, crdsChartName, releaseName, crdsReleaseName
   */
  static resolveVersionAndRegistry(profile) {
    const version = profile?.kgateway?.version ?? KGATEWAY_VERSION;
    const ociRegistry = profile?.kgateway?.ociRegistry ?? KGATEWAY_OCI_REGISTRY;
    const chartName = profile?.kgateway?.chart ?? KGATEWAY_CHART;
    const gatewayApiVersion = profile?.gatewayApi?.version ?? GATEWAY_API_VERSION;
    const gatewayApiChannel = profile?.gatewayApi?.channel ?? 'standard';
    const crdsVersion = profile?.kgatewayCrds?.version ?? version;
    const crdsOciRegistry = profile?.kgatewayCrds?.ociRegistry ?? ociRegistry;
    const crdsChartName = profile?.kgatewayCrds?.chart ?? KGATEWAY_CRDS_CHART;

    return {
      version,
      ociRegistry,
      chartName,
      gatewayApiVersion,
      gatewayApiChannel,
      crdsVersion,
      crdsOciRegistry,
      crdsChartName,
      releaseName: KGATEWAY_RELEASE,
      crdsReleaseName: KGATEWAY_CRDS_RELEASE,
    };
  }

  /**
   * Installs Gateway API CRDs from a GitHub release manifest.
   * @param {string} [gatewayApiVersion] - version to install; defaults to v1.6.1
   * @param {string} [channel] - release channel: 'experimental' or 'standard'
   * @throws {Error} if installation fails
   */
  static async installGatewayAPICRDs(
    gatewayApiVersion = GATEWAY_API_VERSION,
    channel = 'standard',
  ) {
    const spinner = new SpinnerLogger();
    const resolvedChannel = channel === 'experimental' ? 'experimental' : 'standard';
    spinner.start(`Installing Gateway API CRDs ${gatewayApiVersion} (${resolvedChannel})...`);

    try {
      await KubernetesHelper.kubectl([
        'apply',
        '--server-side',
        '-f',
        `https://github.com/kubernetes-sigs/gateway-api/releases/download/${gatewayApiVersion}/${resolvedChannel}-install.yaml`,
      ]);
      spinner.succeed(`Gateway API CRDs ${gatewayApiVersion} (${resolvedChannel}) installed`);
    } catch (error) {
      spinner.fail('Failed to install Gateway API CRDs');
      throw error;
    }
  }

  /**
   * Installs kgateway CRDs via Helm.
   * @param {string} version - CRD chart version
   * @param {string} ociRegistry - OCI registry URL
   * @param {string} releaseName - Helm release name
   * @param {string} chartName - Helm chart name
   * @throws {Error} if installation fails
   */
  static async installKgatewayCRDs(version, ociRegistry, releaseName, chartName) {
    const spinner = new SpinnerLogger();
    spinner.start(`Installing kgateway CRDs ${version}...`);

    try {
      await KubernetesHelper.ensureNamespace(KGATEWAY_NAMESPACE, spinner);

      const helmArgs = [
        'upgrade',
        '-i',
        '--create-namespace',
        '--namespace',
        KGATEWAY_NAMESPACE,
        '--version',
        version,
        releaseName,
        `${ociRegistry}/${chartName}`,
      ];

      await KubernetesHelper.helm(helmArgs);
      spinner.succeed(`kgateway CRDs ${version} installed`);
    } catch (error) {
      spinner.fail('Failed to install kgateway CRDs');
      if (error.stdout) Logger.error(`Helm output: ${error.stdout}`);
      if (error.stderr) Logger.error(`Helm error: ${error.stderr}`);
      throw error;
    }
  }

  /**
   * Removes the Gateway API CRDs by deleting the same upstream release manifest used to
   * install them. Best-effort: other controllers on the cluster may also depend on these
   * cluster-scoped CRDs, so failures are logged rather than thrown.
   * @param {string} [gatewayApiVersion] - version to remove; defaults to v1.6.1
   * @param {string} [channel] - release channel: 'experimental' or 'standard'
   */
  static async cleanupGatewayAPICRDs(
    gatewayApiVersion = GATEWAY_API_VERSION,
    channel = 'standard',
  ) {
    const spinner = new SpinnerLogger();
    const resolvedChannel = channel === 'experimental' ? 'experimental' : 'standard';
    spinner.start(`Removing Gateway API CRDs ${gatewayApiVersion} (${resolvedChannel})...`);

    const result = await KubernetesHelper.kubectl(
      [
        'delete',
        '--ignore-not-found',
        '-f',
        `https://github.com/kubernetes-sigs/gateway-api/releases/download/${gatewayApiVersion}/${resolvedChannel}-install.yaml`,
      ],
      { ignoreError: true },
    );

    if (result?.exitCode === 0) {
      spinner.succeed(`Gateway API CRDs ${gatewayApiVersion} (${resolvedChannel}) removed`);
    } else {
      spinner.fail('Failed to remove Gateway API CRDs');
      Logger.warn('Continuing cleanup; Gateway API CRDs may need to be removed manually');
    }
  }

  /**
   * Installs both Gateway API and kgateway CRDs, optionally resolved from a profile file.
   * @param {?string} profileFile - optional path to profile YAML; if null, uses defaults
   * @throws {Error} if installation fails
   */
  static async installCRDs(profileFile = null) {
    let profile = null;
    if (profileFile) profile = await this.loadProfile(profileFile);

    const {
      gatewayApiVersion,
      gatewayApiChannel,
      crdsVersion,
      crdsOciRegistry,
      crdsReleaseName,
      crdsChartName,
    } = this.resolveVersionAndRegistry(profile);

    await this.installGatewayAPICRDs(gatewayApiVersion, gatewayApiChannel);
    await this.installKgatewayCRDs(crdsVersion, crdsOciRegistry, crdsReleaseName, crdsChartName);
  }

  /**
   * Builds the EnterpriseKgatewayParameters resource that enables the ext-auth, rate-limiter,
   * ext-cache, and WAF shared extensions backing entJWT/entRateLimit/entWAF. The chart enables
   * none of them by default (2.4.0 ships `gatewayClassParametersRefs: {}`), so the base install
   * applies this resource and points the GatewayClass at it. Shape verified against the 2.4.0
   * CRD schema (vendored under test/fixtures/crds), where `spec.kube` is the only spec field.
   * @returns {object} the EnterpriseKgatewayParameters resource
   */
  static buildSharedExtensionsParameters() {
    return {
      apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
      kind: 'EnterpriseKgatewayParameters',
      metadata: { name: SHARED_EXTENSIONS_PARAMETERS_NAME, namespace: KGATEWAY_NAMESPACE },
      spec: {
        kube: {
          sharedExtensions: {
            extauth: { enabled: true },
            ratelimiter: { enabled: true },
            extCache: { enabled: true },
            waf: { enabled: true },
          },
        },
      },
    };
  }

  /**
   * The `--set-string` Helm args pointing `gatewayClassName` at the shared-extensions resource.
   * `group`/`kind` are explicit: without them the controller resolves the ref as the OSS
   * `GatewayParameters` kind, not `EnterpriseKgatewayParameters`.
   * @param {string} gatewayClassName - the GatewayClass the chart manages
   * @returns {string[]} alternating `--set-string`/`key=value` args
   */
  static sharedExtensionsHelmArgs(gatewayClassName) {
    const { apiVersion, kind, metadata } = this.buildSharedExtensionsParameters();
    const ref = {
      group: apiVersion.split('/')[0],
      kind,
      name: metadata.name,
      namespace: metadata.namespace,
    };
    return Object.entries(ref).flatMap(([key, value]) => [
      '--set-string',
      `gatewayClassParametersRefs.${gatewayClassName}.${key}=${value}`,
    ]);
  }

  /**
   * Installs kgateway via Helm chart, optionally using values from a profile file.
   * @param {?string} profileFile - optional path to profile YAML with helmValues
   * @throws {Error} if installation fails
   */
  static async install(profileFile = null) {
    const spinner = new SpinnerLogger();
    let tempValuesFile = null;
    let profile = null;

    if (profileFile) profile = await this.loadProfile(profileFile);
    const { version, ociRegistry, chartName, releaseName } =
      this.resolveVersionAndRegistry(profile);
    const gatewayClassName = profile?.gateway?.gatewayClassName ?? KGATEWAY_GATEWAY_CLASS;

    try {
      spinner.start(`Installing kgateway ${version}...`);

      await KubernetesHelper.applyYaml(
        yaml.dump(this.buildSharedExtensionsParameters(), { lineWidth: -1, indent: 2 }),
        spinner,
      );

      const helmArgs = [
        'upgrade',
        '-i',
        '-n',
        KGATEWAY_NAMESPACE,
        releaseName,
        `${ociRegistry}/${chartName}`,
        '--version',
        version,
        ...this.sharedExtensionsHelmArgs(gatewayClassName),
      ];

      this.addLicenseKeyToHelmArgs(helmArgs);

      if (profile?.helmValues) {
        tempValuesFile = join(tmpdir(), `kgateway-values-${Date.now()}.yaml`);
        await writeFile(tempValuesFile, yaml.dump(profile.helmValues), 'utf8');
        helmArgs.push('-f', tempValuesFile);
      }

      helmArgs.push('--wait', '--timeout', '5m');

      try {
        await KubernetesHelper.helm(helmArgs);
        spinner.succeed('kgateway installed successfully');
      } catch (error) {
        spinner.fail('Failed to install kgateway Helm chart');
        if (error.stdout) Logger.error(`Helm output: ${error.stdout}`);
        if (error.stderr) Logger.error(`Helm error: ${error.stderr}`);
        throw error;
      }

      spinner.start('Waiting for kgateway controller to be ready...');
      try {
        await KubernetesHelper.waitForDeployment(KGATEWAY_NAMESPACE, releaseName, 300, spinner);
        spinner.succeed('kgateway controller is ready');
      } catch {
        Logger.warn(
          `Deployment ${releaseName} not found under that name, checking for other deployments...`,
        );
        const deployments = await KubernetesHelper.kubectl(
          ['get', 'deployments', '-n', KGATEWAY_NAMESPACE, '-o', 'name'],
          { ignoreError: true },
        );
        if (deployments.stdout && deployments.stdout.trim()) {
          Logger.info(`Found deployments: ${deployments.stdout.trim()}`);
          spinner.succeed('Components are ready (deployment check skipped)');
        } else {
          spinner.fail('No deployments found');
          throw new Error('No kgateway deployments found in namespace');
        }
      }
    } catch (error) {
      spinner.fail('Failed to install kgateway');
      spinner.clear();
      if (error.message) Logger.error(`Installation error: ${error.message}`);
      if (error.stdout) Logger.error(`Helm output: ${error.stdout}`);
      if (error.stderr) Logger.error(`Helm error: ${error.stderr}`);
      throw error;
    } finally {
      if (tempValuesFile) {
        try {
          await unlink(tempValuesFile);
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }

  /**
   * Looks up the installed kgateway Helm release by name.
   * @returns {Promise<?string>} the release name if installed, otherwise null
   * @throws {Error} if the Kubernetes API is unreachable
   */
  static async detectInstalledRelease() {
    if (!(await KubernetesHelper.isClusterAccessible())) {
      throw new Error(
        'Cannot reach the Kubernetes API - check your kubeconfig/credentials before continuing.',
      );
    }

    try {
      const result = await KubernetesHelper.helm(['list', '-n', KGATEWAY_NAMESPACE, '-o', 'json'], {
        ignoreError: true,
      });
      if (!result?.stdout) return null;
      const releases = JSON.parse(result.stdout);
      const names = new Set((releases || []).map(r => r.name));
      return names.has(KGATEWAY_RELEASE) ? KGATEWAY_RELEASE : null;
    } catch {
      return null;
    }
  }

  /**
   * Looks up the installed kgateway CRDs Helm release by name. Checked by listing releases
   * rather than assuming the constant name, since a profile's kgatewayCrds.chart could in
   * principle have been installed under a different release name than the current default.
   * @returns {Promise<?string>} the CRDs release name if installed, otherwise null
   * @throws {Error} if the Kubernetes API is unreachable
   */
  static async detectInstalledCrdsRelease() {
    if (!(await KubernetesHelper.isClusterAccessible())) {
      throw new Error(
        'Cannot reach the Kubernetes API - check your kubeconfig/credentials before continuing.',
      );
    }

    try {
      const result = await KubernetesHelper.helm(['list', '-n', KGATEWAY_NAMESPACE, '-o', 'json'], {
        ignoreError: true,
      });
      if (!result?.stdout) return null;
      const releases = JSON.parse(result.stdout);
      const names = new Set((releases || []).map(r => r.name));
      return names.has(KGATEWAY_CRDS_RELEASE) ? KGATEWAY_CRDS_RELEASE : null;
    } catch {
      return null;
    }
  }

  /**
   * Removes the kgateway CRDs chart. Helm never deletes CRDs installed via a chart's crds/
   * directory on `helm uninstall` (a deliberate Helm design choice to avoid wiping out CRs
   * cluster-wide on a routine uninstall) - `helm uninstall` alone only removes the release's
   * tracking metadata, leaving the CRD objects themselves in place. This fetches the exact CRD
   * manifests the installed chart version defines via `helm show crds` and deletes them
   * explicitly before uninstalling the release.
   * @param {string} crdsReleaseName - the Helm release name to uninstall
   * @param {object} [chart] - the chart coordinates the release was installed from
   * @param {string} [chart.version] - chart version
   * @param {string} [chart.ociRegistry] - OCI registry URL
   * @param {string} [chart.chartName] - chart name
   */
  static async cleanupKgatewayCRDs(crdsReleaseName, { version, ociRegistry, chartName } = {}) {
    const spinner = new SpinnerLogger();
    spinner.start(`Removing kgateway CRDs ${crdsReleaseName}...`);

    if (version && ociRegistry && chartName) {
      const crdManifests = await KubernetesHelper.helm(
        ['show', 'crds', `${ociRegistry}/${chartName}`, '--version', version],
        { ignoreError: true },
      );
      if (crdManifests?.stdout?.trim()) {
        await KubernetesHelper.kubectl(['delete', '--ignore-not-found', '-f', '-'], {
          input: crdManifests.stdout,
          ignoreError: true,
        });
      } else {
        Logger.warn(
          `Could not fetch CRD manifests for ${ociRegistry}/${chartName}@${version}; CRD objects may need to be removed manually`,
        );
      }
    } else {
      Logger.warn(
        'No chart version/registry resolved; CRD objects may need to be removed manually',
      );
    }

    await KubernetesHelper.helm(['uninstall', crdsReleaseName, '-n', KGATEWAY_NAMESPACE, '--wait']);
    spinner.succeed(`kgateway CRDs ${crdsReleaseName} removed`);
  }

  /**
   * Verifies that the kgateway Helm release is installed, logging the outcome.
   * @returns {Promise<boolean>} true if installed, false otherwise
   */
  static async verify() {
    Logger.info('Verifying kgateway installation...');
    try {
      const releaseName = await this.detectInstalledRelease();
      if (releaseName) {
        Logger.success('kgateway is installed');
        return true;
      }
      Logger.error('kgateway is not installed');
      return false;
    } catch (error) {
      Logger.error('Failed to verify kgateway');
      Logger.debug(`Verification error: ${error.message}`);
      return false;
    }
  }

  /**
   * Prints the kgateway Helm release, deployments, and Gateways to stdout.
   * Logs an error and returns early if kgateway is not installed or the cluster is unreachable.
   */
  static async status() {
    Logger.info('Checking kgateway status...');

    let releaseName;
    let result;
    try {
      releaseName = await this.detectInstalledRelease();
      result = await KubernetesHelper.helm(['list', '-n', KGATEWAY_NAMESPACE], {
        ignoreError: true,
      });
    } catch (error) {
      Logger.error(error.message);
      return;
    }

    if (!releaseName || !result.stdout.includes(releaseName)) {
      Logger.error('kgateway is not installed');
      return;
    }

    console.log('\nHelm release:');
    console.log(result.stdout);

    console.log('\nDeployments:');
    console.log(
      (await KubernetesHelper.kubectl(['get', 'deployments', '-n', KGATEWAY_NAMESPACE])).stdout,
    );

    console.log('\nGateways:');
    const gatewaysResult = await KubernetesHelper.kubectl(
      ['get', 'gateways', '-n', KGATEWAY_NAMESPACE],
      { ignoreError: true },
    );
    console.log(gatewaysResult.stdout || 'No gateways found');
  }

  /**
   * Records which profile (if any) was used for the last successful install, so
   * `base clean` and later sub-projects' addon cleanup can target the right one.
   * @param {object} [options]
   * @param {?string} [options.profileName] - profile name to record; clears the state if omitted
   */
  static async recordInstallState({ profileName } = {}) {
    if (!profileName) {
      await this.clearInstallState();
      return;
    }

    const configMap = {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        name: INSTALL_STATE_CONFIGMAP,
        namespace: KGATEWAY_NAMESPACE,
        labels: { 'app.kubernetes.io/managed-by': 'kgateway-field-kit' },
      },
      data: { profile: profileName },
    };

    await KubernetesHelper.applyYaml(yaml.dump(configMap));
  }

  /**
   * Reads back the profile name recorded by the last successful install.
   * @returns {Promise<?string>} the recorded profile name, or null if none is recorded
   */
  static async getInstalledProfile() {
    try {
      const result = await KubernetesHelper.kubectl(
        [
          'get',
          'configmap',
          INSTALL_STATE_CONFIGMAP,
          '-n',
          KGATEWAY_NAMESPACE,
          '-o',
          'jsonpath={.data.profile}',
        ],
        { ignoreError: true },
      );
      return result.stdout.trim() || null;
    } catch {
      return null;
    }
  }

  /** Deletes the install-state ConfigMap, if present. Never throws. */
  static async clearInstallState() {
    try {
      await KubernetesHelper.kubectl([
        'delete',
        'configmap',
        INSTALL_STATE_CONFIGMAP,
        '-n',
        KGATEWAY_NAMESPACE,
        '--ignore-not-found=true',
      ]);
    } catch {
      // Ignore errors
    }
  }

  /**
   * Removes the ext-auth, ext-cache, rate-limiter, and WAF extension workloads the kgateway
   * controller provisions per-GatewayClass (labeled `gateway.solo.io/gatewayclass`). The
   * controller creates these directly - they're not templated by the Helm chart and carry no
   * ownerReference - so `helm uninstall` alone leaves them running indefinitely.
   * @param {string} gatewayClassName
   */
  static async cleanupGatewayClassExtensions(gatewayClassName) {
    await KubernetesHelper.kubectl(
      [
        'delete',
        'deployment,service,serviceaccount,secret',
        '-n',
        KGATEWAY_NAMESPACE,
        '-l',
        `gateway.solo.io/gatewayclass=${gatewayClassName}`,
        '--ignore-not-found=true',
      ],
      { ignoreError: true },
    );
  }

  /**
   * Removes the kgateway Gateway, its GatewayClass extension workloads, the Helm release, and
   * install-state ConfigMap. When `deleteAddons` is set, also removes the kgateway CRDs Helm
   * release and the upstream Gateway API CRDs - these are cluster-scoped and otherwise never
   * cleaned up, which left exactly this kind of orphaned state behind for a later install to
   * collide with.
   * No-op if the cluster is unreachable or kgateway is not installed.
   * @param {object} [options]
   * @param {boolean} [options.deleteAddons] - also remove the kgateway and Gateway API CRDs
   * @param {?object} [options.profile] - profile used to resolve which Gateway API version/channel was installed
   * @throws {Error} if the Helm uninstall itself fails
   */
  static async uninstall({ deleteAddons = false, profile = null } = {}) {
    Logger.info('Uninstalling kgateway...');

    if (!(await KubernetesHelper.isClusterAccessible())) {
      Logger.info('No cluster connection available, nothing to clean up');
      return;
    }

    try {
      await KubernetesHelper.kubectl(
        [
          'delete',
          'gateway',
          KGATEWAY_GATEWAY_NAME,
          '-n',
          KGATEWAY_NAMESPACE,
          '--ignore-not-found=true',
        ],
        { ignoreError: true },
      );

      await this.cleanupGatewayClassExtensions(
        profile?.gateway?.gatewayClassName ?? KGATEWAY_GATEWAY_CLASS,
      );

      const releaseName = await this.detectInstalledRelease();

      if (releaseName) {
        await KubernetesHelper.helm(['uninstall', releaseName, '-n', KGATEWAY_NAMESPACE, '--wait']);
        Logger.success('kgateway uninstalled');
      } else {
        Logger.info('kgateway helm release not found, skipping uninstall');
      }

      await this.clearInstallState();

      // The EnterpriseKgatewayParameters CR `install()` applies isn't deleted here individually:
      // it carries no ownerReference (same reason cleanupGatewayClassExtensions exists above), but
      // deleting its CRD below (deleteAddons path) cascades to remove it, and re-applying it on
      // the next install() is idempotent either way.
      if (deleteAddons) {
        const {
          gatewayApiVersion,
          gatewayApiChannel,
          crdsVersion,
          crdsOciRegistry,
          crdsChartName,
        } = this.resolveVersionAndRegistry(profile);

        const crdsReleaseName = await this.detectInstalledCrdsRelease();
        if (crdsReleaseName) {
          await this.cleanupKgatewayCRDs(crdsReleaseName, {
            version: crdsVersion,
            ociRegistry: crdsOciRegistry,
            chartName: crdsChartName,
          });
        } else {
          Logger.info('kgateway CRDs helm release not found, skipping uninstall');
        }

        await this.cleanupGatewayAPICRDs(gatewayApiVersion, gatewayApiChannel);
      }
    } catch (error) {
      Logger.error(`Failed to uninstall kgateway: ${error.message}`);
      throw error;
    }
  }

  /**
   * Creates a Gateway API Gateway object for kgateway proxy.
   * @param {?string} profileFile - optional path to profile YAML
   * @throws {Error} if kgateway is not installed or Gateway creation fails
   */
  static async installProxy(profileFile = null) {
    const spinner = new SpinnerLogger();

    const isInstalled = await this.verify();
    if (!isInstalled) {
      Logger.error('kgateway is not installed. Run: kgwfk base install first');
      throw new Error('kgateway not installed');
    }

    spinner.start('Creating kgateway Gateway...');

    let profile = null;
    if (profileFile) profile = await this.loadProfile(profileFile);

    const gatewayHostname = profile?.gateway?.hostname;
    const gatewayClassName = profile?.gateway?.gatewayClassName ?? KGATEWAY_GATEWAY_CLASS;
    const gatewayName = profile?.gateway?.name ?? KGATEWAY_GATEWAY_NAME;
    const skygateGatewayHostnames = profile?.skygateGateway?.hostnames;
    const skygateIncludeHttpListener = !!profile?.skygateGateway?.includeHttpListener;

    const gateway = {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'Gateway',
      metadata: { name: gatewayName, namespace: KGATEWAY_NAMESPACE },
      spec: {
        gatewayClassName,
        listeners: [
          {
            name: 'http',
            port: 80,
            protocol: 'HTTP',
            allowedRoutes: { namespaces: { from: 'All' } },
          },
        ],
      },
    };

    await KubernetesHelper.applyYaml(yaml.dump(gateway, { lineWidth: -1, indent: 2 }), spinner);
    spinner.succeed('kgateway Gateway created');

    spinner.start('Waiting for kgateway proxy to be ready...');
    await KubernetesHelper.waitForDeployment(KGATEWAY_NAMESPACE, gatewayName, 300, spinner);
    spinner.succeed('kgateway proxy is ready');

    if (gatewayHostname) {
      try {
        await KubernetesHelper.kubectl([
          'annotate',
          'service',
          gatewayName,
          '-n',
          KGATEWAY_NAMESPACE,
          `external-dns.kubernetes.io/hostname=${gatewayHostname}`,
          '--overwrite',
        ]);
        spinner.info(`Annotated Service for DNS: ${gatewayHostname}`);
      } catch {
        Logger.warn(
          'Could not annotate Service for external-dns - no DNS record will be created automatically (the external-dns addon is a later sub-project)',
        );
      }
    }

    try {
      const address = await KubernetesHelper.getLoadBalancerAddress(
        KGATEWAY_NAMESPACE,
        gatewayName,
        60,
      );
      Logger.success(`Gateway address: ${address}`);
      console.log(`export KGATEWAY_ADDRESS=${address}`);
    } catch {
      Logger.warn('LoadBalancer address not yet assigned');
      Logger.info('For local testing, use port-forwarding:');
      Logger.info(
        `  kubectl port-forward -n ${KGATEWAY_NAMESPACE} deployment/${gatewayName} 8080:80`,
      );
    }

    FeatureManager.setGatewayRef({ name: gatewayName, namespace: KGATEWAY_NAMESPACE });

    if (skygateGatewayHostnames?.length) {
      spinner.start('Creating dedicated TLS Gateway for skygate...');
      await DedicatedGateway.install({
        name: SKYGATE_GATEWAY_NAME,
        namespace: KGATEWAY_NAMESPACE,
        hostnames: skygateGatewayHostnames,
        label: 'skygate',
        gatewayClassName,
        includeHttpListener: skygateIncludeHttpListener,
        spinner,
      });

      // skygate's frontend uses a WebSocket for its live flight-map - Envoy rejects upgrade
      // requests by default, so this needs to be explicitly enabled on skygate's own Gateway.
      // HTTPListenerPolicy was removed in kgateway 2.4.0 - ListenerPolicy replaces it, with
      // every field but targetRefs/targetSelectors moved under spec.default.httpSettings
      // (see kgateway's migrating-httplistenerpolicy-to-listenerpolicy.md).
      const websocketPolicy = {
        apiVersion: 'gateway.kgateway.dev/v1alpha1',
        kind: 'ListenerPolicy',
        metadata: { name: 'enable-websocket', namespace: KGATEWAY_NAMESPACE },
        spec: {
          targetRefs: [
            { group: 'gateway.networking.k8s.io', kind: 'Gateway', name: SKYGATE_GATEWAY_NAME },
          ],
          default: { httpSettings: { upgradeConfig: { enabledUpgrades: ['websocket'] } } },
        },
      };
      await KubernetesHelper.applyYaml(
        yaml.dump(websocketPolicy, { lineWidth: -1, indent: 2 }),
        spinner,
      );

      // Use cases route through their own dedicated, TLS-terminated Gateway rather than
      // the base install's proof-of-install kgw-gateway.
      FeatureManager.setGatewayRef({ name: SKYGATE_GATEWAY_NAME, namespace: KGATEWAY_NAMESPACE });
    }
  }
}
