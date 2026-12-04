import { Feature } from '../../src/lib/feature.js';
import { KubernetesHelper, CommandRunner } from '../../src/lib/common.js';

const ARGO_ROLLOUTS_CHART_VERSION = '2.43.0';
// Default plugin release verified during this feature's implementation - the plugin ecosystem
// is out-of-tree and versions independently of the core Argo Rollouts chart, so it's also
// independently overridable via config.gatewayApiPluginVersion.
const GATEWAY_API_PLUGIN_VERSION = 'v0.17.0';
const GATEWAY_API_PLUGIN_RELEASES_BASE_URL =
  'https://github.com/argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi/releases/download';

/**
 * Installs Argo Rollouts plus its Gateway API traffic-routing plugin, so a Rollout's canary
 * steps can drive weight changes on a real Gateway API HTTPRoute (patches backendRefs[].weight
 * directly - the HTTPRoute and its stable/canary backendRefs must already exist; this plugin
 * does not create or own the route itself).
 */
export class ArgoRolloutsFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.namespace = config.namespace || 'argo-rollouts';
    this.chartVersion = config.version || ARGO_ROLLOUTS_CHART_VERSION;
    this.gatewayApiPluginVersion = config.gatewayApiPluginVersion || GATEWAY_API_PLUGIN_VERSION;
  }

  /** Raw binary download URL - the controller fetches this directly over HTTP at startup, not a container image. */
  get gatewayApiPluginLocation() {
    return `${GATEWAY_API_PLUGIN_RELEASES_BASE_URL}/${this.gatewayApiPluginVersion}/gatewayapi-plugin-linux-amd64`;
  }

  async deploy() {
    this.log('Installing Argo Rollouts...', 'info');

    await CommandRunner.run(
      'helm',
      ['repo', 'add', 'argo', 'https://argoproj.github.io/argo-helm'],
      {
        ignoreError: true,
      },
    );
    await CommandRunner.run('helm', ['repo', 'update', 'argo'], { ignoreError: true });

    await KubernetesHelper.helm([
      'upgrade',
      '-i',
      'argo-rollouts',
      'argo/argo-rollouts',
      '-n',
      this.namespace,
      '--version',
      this.chartVersion,
      '--create-namespace',
      '--wait',
      '--timeout',
      '5m',
      // The chart creates and owns its own argo-rollouts-config ConfigMap (controller.
      // createConfigmap defaults to true) - applying a competing one ourselves via kubectl
      // would fail Helm's ownership check, since it'd see an unmanaged resource with the same
      // name. trafficRouterPlugins is exactly the values field the chart exposes for this.
      '--set-json',
      `controller.trafficRouterPlugins=[{"name":"argoproj-labs/gatewayAPI","location":"${this.gatewayApiPluginLocation}"}]`,
    ]);

    await KubernetesHelper.waitForDeployment(this.namespace, 'argo-rollouts', 300, this.spinner);

    this.log('Argo Rollouts installed successfully', 'success');
  }

  async cleanup() {
    this.log('Cleaning up Argo Rollouts...', 'info');
    await KubernetesHelper.helm(['uninstall', 'argo-rollouts', '-n', this.namespace], {
      ignoreError: true,
    });
    this.log('Argo Rollouts cleaned up', 'success');
  }
}
