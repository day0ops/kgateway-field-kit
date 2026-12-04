import yaml from 'js-yaml';
import { KgatewayManager } from '../kgateway.js';
import { DedicatedGateway } from '../dedicated-gateway.js';
import { AddonInstaller } from '../addons.js';
import { AddonAdapter } from './addon.js';

// Mirrors KGATEWAY_NAMESPACE/KGATEWAY_GATEWAY_NAME/KGATEWAY_GATEWAY_CLASS in src/lib/kgateway.js
// - not exported there, so redefined here the same way src/lib/feature.js and
// src/lib/usecases.js already redefine KGATEWAY_NAMESPACE. Exported for the rest of the runbook
// pipeline, so it doesn't redefine them a further time.
export const KGATEWAY_NAMESPACE = process.env.KGATEWAY_NAMESPACE || 'kgateway-system';
export const KGATEWAY_GATEWAY_NAME = 'kgw-gateway';
const KGATEWAY_GATEWAY_CLASS = 'enterprise-kgateway';
const SKYGATE_GATEWAY_NAME = 'skygate-gateway';

function dumpYaml(resource) {
  return yaml.dump(resource, { lineWidth: -1, indent: 2 }).trimEnd();
}

/**
 * Renders the customer-facing "Install" section of a generated runbook: prerequisites, the
 * kgateway/Gateway API CRDs and chart install commands, the base `kgw-gateway` Gateway (always),
 * the dedicated `skygate-gateway` Gateway (when the profile declares one), a component-versions
 * table, and every selected addon's own section. Never touches a live cluster -
 * `DedicatedGateway.build()` only constructs the resource object, which this module dumps to
 * YAML itself (`DedicatedGateway.install()`, which applies it, is never called here).
 */
export class InstallAdapter {
  /**
   * Env vars the install section requires: the kgateway license plus every declared addon's
   * own required env vars (deduped by name, first occurrence wins), delegated to
   * `AddonAdapter.envVarsFor` - the same dynamic-`import()`-based sidecar loader `generate()`
   * already uses for `AddonAdapter.generate`.
   * @param {object} profile - resolved Profile spec (`spec.addons[]`)
   * @returns {Promise<Array<{name: string, required: boolean, description: string}>>}
   */
  static async envVarsFor(profile) {
    const vars = [
      {
        name: 'ENTERPRISE_KGATEWAY_LICENSE',
        required: true,
        description: 'Solo Enterprise for kgateway license key',
      },
    ];
    const seen = new Set(vars.map(v => v.name));

    for (const addon of profile?.addons || []) {
      const addonVars = await AddonAdapter.envVarsFor(addon.name, addon);
      for (const v of addonVars) {
        if (!seen.has(v.name)) {
          seen.add(v.name);
          vars.push(v);
        }
      }
    }

    return vars;
  }

  /**
   * Non-secret export values the install itself contributes (`KGATEWAY_VERSION`,
   * `GATEWAY_API_VERSION`, `KGATEWAY_CRDS_VERSION` - always exported as three distinct vars, even
   * when the CRDs version resolves equal to the chart version today, so the two commands stay
   * independently bumpable if they ever diverge), plus every selected addon's own
   * (`AddonAdapter.envExportsFor`), in profile order (not deduped - the caller merges).
   * @param {object} profile - resolved Profile spec (`spec.addons[]`, `spec.kgateway`, `spec.gatewayApi`)
   * @returns {Promise<Array<{key: string, value: string, group: string}>>}
   */
  static async envExportsFor(profile) {
    const { version, gatewayApiVersion, crdsVersion } =
      KgatewayManager.resolveVersionAndRegistry(profile);
    const exports = [
      { key: 'KGATEWAY_VERSION', value: version, group: 'versions' },
      { key: 'GATEWAY_API_VERSION', value: gatewayApiVersion, group: 'versions' },
      { key: 'KGATEWAY_CRDS_VERSION', value: crdsVersion, group: 'versions' },
    ];
    for (const addon of profile?.addons || []) {
      exports.push(...(await AddonAdapter.envExportsFor(addon.name, addon)));
    }
    return exports;
  }

  /**
   * The Gateway ref `KgatewayManager.installProxy()` leaves `FeatureManager` pointing at once the
   * install finishes (src/lib/kgateway.js:691-723): the dedicated `skygate-gateway` when the
   * profile declares `skygateGateway.hostnames`, otherwise the base Gateway. Every post-Gateway
   * addon and use-case route rendered after this section must attach to it.
   * @param {object} profile - resolved Profile spec
   * @returns {{name: string, namespace: string}}
   */
  static gatewayRefFor(profile) {
    if (profile?.skygateGateway?.hostnames?.length) {
      return { name: SKYGATE_GATEWAY_NAME, namespace: KGATEWAY_NAMESPACE };
    }
    return { name: profile?.gateway?.name ?? KGATEWAY_GATEWAY_NAME, namespace: KGATEWAY_NAMESPACE };
  }

  /**
   * Renders the full "Install" section markdown.
   * @param {object} profile - resolved Profile spec, templates already resolved against the
   *   caller's genericized Environment
   * @param {object} _genericizedEnv - genericized Environment doc; accepted for interface
   *   consistency with the other runbook adapters - the install section needs nothing from it
   *   beyond what the caller already resolved into `profile`
   * @returns {Promise<string>}
   */
  static async generate(profile, _genericizedEnv) {
    const {
      version,
      ociRegistry,
      chartName,
      gatewayApiVersion,
      gatewayApiChannel,
      crdsVersion,
      crdsOciRegistry,
      crdsChartName,
      releaseName,
      crdsReleaseName,
    } = KgatewayManager.resolveVersionAndRegistry(profile);
    const gatewayClassName = profile?.gateway?.gatewayClassName ?? KGATEWAY_GATEWAY_CLASS;

    const sections = [
      this._renderPrerequisites(),
      this._renderInstallCommands({
        version,
        ociRegistry,
        chartName,
        gatewayApiVersion,
        gatewayApiChannel,
        crdsVersion,
        crdsOciRegistry,
        crdsChartName,
        releaseName,
        crdsReleaseName,
        gatewayClassName,
      }),
    ];

    sections.push(this._renderBaseGateway(profile));

    if (profile?.skygateGateway?.hostnames?.length) {
      sections.push(this._renderDedicatedGateway(profile));
    }

    sections.push(
      this._renderComponentVersions({
        version,
        crdsVersion,
        gatewayApiVersion,
        gatewayApiChannel,
        addons: profile?.addons,
      }),
    );

    const addonSections = await this._renderAddons(profile?.addons);
    if (addonSections) sections.push(addonSections);

    return sections.join('\n\n');
  }

  /** Prerequisite CLI tools, same table agentgateway-field-kit's runbook renders. */
  static _renderPrerequisites() {
    return [
      '## Prerequisites',
      '',
      'Ensure the following tools are installed and on your PATH:',
      '',
      '| Tool | Purpose |',
      '|------|---------|',
      '| `kubectl` | Kubernetes CLI |',
      '| `helm` | Kubernetes package manager |',
      '| `curl` | HTTP testing |',
      '| `jq` | JSON processing |',
      '',
      'A running Kubernetes cluster with the current context pointing to it is assumed.',
    ].join('\n');
  }

  /**
   * Mirrors the exact commands `KgatewayManager.installCRDs()`/`.install()` issue - except every
   * resolved version is referenced via its exported `${VAR}` placeholder (`envExportsFor` above)
   * rather than interpolated as a literal, so a customer who bumps the exported version actually
   * changes what these commands install. `resolvedChannel` ('standard'/'experimental') is a
   * structural choice, not a version, and stays literal. The `EnterpriseKgatewayParameters` apply
   * and `gatewayClassParametersRefs` flags mirror `KgatewayManager.install()` - without them,
   * `entJWT`/`entRateLimit`/`entWAF` silently don't work on a runbook-only install.
   */
  static _renderInstallCommands({
    ociRegistry,
    chartName,
    gatewayApiChannel,
    crdsOciRegistry,
    crdsChartName,
    releaseName,
    crdsReleaseName,
    gatewayClassName,
  }) {
    const resolvedChannel = gatewayApiChannel === 'experimental' ? 'experimental' : 'standard';
    const sharedExtensions = KgatewayManager.buildSharedExtensionsParameters();
    const helmArgs = KgatewayManager.sharedExtensionsHelmArgs(gatewayClassName);
    const parametersRefFlags = [];
    for (let i = 0; i < helmArgs.length; i += 2)
      parametersRefFlags.push(`  ${helmArgs[i]} ${helmArgs[i + 1]} \\`);

    return [
      '## Install Gateway API CRDs & kgateway',
      '',
      `Install the Gateway API ${resolvedChannel} channel CRDs (\${GATEWAY_API_VERSION}):`,
      '',
      '```bash',
      `kubectl apply --server-side -f https://github.com/kubernetes-sigs/gateway-api/releases/download/\${GATEWAY_API_VERSION}/${resolvedChannel}-install.yaml`,
      '```',
      '',
      'Install the kgateway CRDs:',
      '',
      '```bash',
      `helm upgrade -i --create-namespace --namespace ${KGATEWAY_NAMESPACE} \\`,
      '  --version ${KGATEWAY_CRDS_VERSION} \\',
      `  ${crdsReleaseName} ${crdsOciRegistry}/${crdsChartName}`,
      '```',
      '',
      'Enable the ext-auth, rate-limiter, ext-cache, and WAF shared extensions that `entJWT`/`entRateLimit`/`entWAF` depend on. The chart enables none of them by default, so this resource is attached to the GatewayClass through the `gatewayClassParametersRefs` Helm value below:',
      '',
      '```bash',
      "kubectl apply --server-side --force-conflicts -f - <<'EOF'",
      dumpYaml(sharedExtensions),
      'EOF',
      '```',
      '',
      'Install kgateway:',
      '',
      '```bash',
      `helm upgrade -i -n ${KGATEWAY_NAMESPACE} ${releaseName} ${ociRegistry}/${chartName} \\`,
      '  --version ${KGATEWAY_VERSION} \\',
      '  --set-string licensing.licenseKey=${ENTERPRISE_KGATEWAY_LICENSE} \\',
      ...parametersRefFlags,
      '  --wait --timeout 5m',
      '```',
    ].join('\n');
  }

  /**
   * The base `kgw-gateway` Gateway `KgatewayManager.installProxy()` creates unconditionally on
   * every install (src/lib/kgateway.js:632-647), before it ever checks whether a dedicated
   * `skygate-gateway` is also configured. Rendered regardless of `skygateGateway` - when no
   * dedicated Gateway is configured, this is the Gateway `FeatureManager.getGatewayRef()`
   * defaults use-case routes to.
   */
  static _renderBaseGateway(profile) {
    const gatewayName = profile?.gateway?.name ?? KGATEWAY_GATEWAY_NAME;
    const gatewayClassName = profile?.gateway?.gatewayClassName ?? KGATEWAY_GATEWAY_CLASS;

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

    return [
      `## Base Gateway: ${gatewayName}`,
      '',
      '`kgwfk base install` creates this Gateway on every install, as a proof-of-install smoke test for the kgateway proxy:',
      '',
      '```yaml',
      dumpYaml(gateway),
      '```',
    ].join('\n');
  }

  /**
   * The dedicated `skygate-gateway` Gateway every use case's routes target instead, when the
   * profile configures one, plus the `enable-websocket` ListenerPolicy - same literal shape
   * `KgatewayManager.installProxy()` builds at src/lib/kgateway.js:693-719, just built directly
   * via `DedicatedGateway.build()` and dumped to YAML here rather than applied.
   */
  static _renderDedicatedGateway(profile) {
    const { hostnames, includeHttpListener } = profile.skygateGateway;

    const gateway = DedicatedGateway.build({
      name: SKYGATE_GATEWAY_NAME,
      namespace: KGATEWAY_NAMESPACE,
      hostnames,
      gatewayClassName: profile?.gateway?.gatewayClassName,
      includeHttpListener: !!includeHttpListener,
    });

    // skygate's frontend uses a WebSocket for its live flight-map - Envoy rejects upgrade
    // requests by default, so this needs to be explicitly enabled on skygate's own Gateway.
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

    return [
      '## Dedicated Gateway: skygate-gateway',
      '',
      "Every use case's routes target this dedicated, TLS-terminated Gateway rather than the base Gateway above:",
      '',
      '```yaml',
      dumpYaml(gateway),
      '```',
      '',
      "Enable WebSocket upgrades on it (needed by skygate's live flight-map frontend; Envoy rejects upgrade requests by default):",
      '',
      '```yaml',
      dumpYaml(websocketPolicy),
      '```',
    ].join('\n');
  }

  /** Component-versions table: core kgateway stack plus every addon's resolved version. */
  static _renderComponentVersions({
    version,
    crdsVersion,
    gatewayApiVersion,
    gatewayApiChannel,
    addons,
  }) {
    const rows = [
      `| kgateway | \`${version}\` |`,
      ...(crdsVersion !== version ? [`| kgateway CRDs | \`${crdsVersion}\` |`] : []),
      `| Gateway API | \`${gatewayApiVersion}\` (${gatewayApiChannel}) |`,
      ...(addons || []).filter(a => a.version).map(a => `| ${a.name} | \`${a.version}\` |`),
    ];

    return [
      '## Component Versions',
      '',
      '| Component | Version |',
      '|-----------|---------|',
      ...rows,
    ].join('\n');
  }

  /**
   * Every selected addon's cleanup commands (`AddonAdapter.cleanupFor`), in reverse install order.
   * @param {object} profile - resolved Profile spec (`spec.addons[]`)
   * @returns {Promise<string>} rendered markdown, empty when no addon is selected
   */
  static async cleanupFor(profile) {
    const { preGateway, postGateway } = AddonInstaller.splitByGatewayDependency(
      profile?.addons || [],
    );
    const rendered = [];
    for (const addon of [...preGateway, ...postGateway].reverse()) {
      rendered.push((await AddonAdapter.cleanupFor(addon.name, addon)).trimEnd());
    }
    return rendered.join('\n\n');
  }

  /** Every selected addon's own section, in the same preGateway/postGateway order `base install` uses. */
  static async _renderAddons(addons) {
    const { preGateway, postGateway } = AddonInstaller.splitByGatewayDependency(addons || []);
    const ordered = [...preGateway, ...postGateway];
    if (ordered.length === 0) return '';

    const rendered = [];
    for (const addon of ordered) {
      rendered.push((await AddonAdapter.generate(addon.name, addon)).trimEnd());
    }
    return ['## Addons', ...rendered].join('\n\n');
  }
}
