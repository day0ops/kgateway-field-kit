import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

/**
 * Drops the plain HTTP listener from the shared Gateway, leaving only HTTPS - demonstrates
 * that enforcing TLS at the infra level means there's no longer a listener to connect to on
 * port 80 at all, not just that a route stopped matching it.
 */
export class GatewayHttpsOnlyFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.hostname = config.hostname;
  }

  /** @throws {Error} if config.hostname is missing */
  validate() {
    if (!this.hostname) {
      throw new Error('gateway-https-only requires config.hostname');
    }
    return true;
  }

  buildGateway(includeHttpListener) {
    const gatewayRef = FeatureManager.getGatewayRef();
    return DedicatedGateway.build({
      name: gatewayRef.name,
      namespace: gatewayRef.namespace,
      hostname: this.hostname,
      includeHttpListener,
    });
  }

  async deploy() {
    await this.applyResource(this.buildGateway(false));
  }

  /** Restores the dual-listener Gateway - it's shared infrastructure, not owned by this screen. */
  async cleanup() {
    await this.applyResource(this.buildGateway(true));
  }
}
