import yaml from 'js-yaml';
import { KubernetesHelper, Logger } from './common.js';

const DEFAULT_GATEWAY_CLASS = 'enterprise-kgateway';
const DEFAULT_CLUSTER_ISSUER = 'letsencrypt-dns';

/**
 * Builds and manages a dedicated, TLS-terminated Gateway for a single service - its own
 * Envoy proxy and LoadBalancer Service, with a cert-manager-issued certificate via Gateway
 * API's cert-manager gateway-shim integration (triggered by the cert-manager.io/cluster-issuer
 * annotation) - rather than sharing kgw-gateway's single HTTP listener.
 */
export class DedicatedGateway {
  /**
   * The suffix `build()` appends to listener (and cert) names once more than one hostname
   * shares a Gateway, so each stays addressable by index (e.g. `https-0`, `https-1`). Single
   * source of truth for this convention - callers that need to target one specific listener
   * directly (e.g. a per-tenant `ListenerPolicy`'s `sectionName`) must derive it from here
   * rather than reimplementing the formula.
   */
  static listenerSuffix(hosts, i) {
    return hosts.length > 1 ? `-${i}` : '';
  }

  /** The `https` listener's own name for hostname index `i` of `hosts` - use this to target it via `sectionName`. */
  static httpsListenerName(hosts, i) {
    return `https${this.listenerSuffix(hosts, i)}`;
  }

  /**
   * Builds the Gateway object with an HTTPS listener per hostname (SNI-routed, each with its
   * own cert-manager-issued certificate) and cert-manager TLS annotation. Optionally prepends
   * an HTTP:80 listener per hostname too, for routes that need to start on plain HTTP before
   * flipping to TLS. Pass `hostname` for the common single-hostname case (listener/cert names
   * stay unsuffixed); pass `hostnames` (array) when more than one service shares this Gateway.
   */
  static build({
    name,
    namespace,
    hostname,
    hostnames,
    gatewayClassName = DEFAULT_GATEWAY_CLASS,
    clusterIssuer = DEFAULT_CLUSTER_ISSUER,
    includeHttpListener = false,
  }) {
    const hosts = hostnames ?? [hostname];
    const listeners = [];

    hosts.forEach((host, i) => {
      const suffix = this.listenerSuffix(hosts, i);

      if (includeHttpListener) {
        listeners.push({
          name: `http${suffix}`,
          port: 80,
          protocol: 'HTTP',
          hostname: host,
          allowedRoutes: { namespaces: { from: 'All' } },
        });
      }

      listeners.push({
        name: this.httpsListenerName(hosts, i),
        port: 443,
        protocol: 'HTTPS',
        hostname: host,
        tls: { mode: 'Terminate', certificateRefs: [{ name: `${name}${suffix}-tls` }] },
        allowedRoutes: { namespaces: { from: 'All' } },
      });
    });

    return {
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'Gateway',
      metadata: {
        name,
        namespace,
        annotations: { 'cert-manager.io/cluster-issuer': clusterIssuer },
      },
      spec: { gatewayClassName, listeners },
    };
  }

  /**
   * Applies the Gateway, waits for its proxy to be ready, and annotates its Service for
   * external-dns. Best-effort on the LoadBalancer address - logs a warning rather than
   * failing the whole install if one isn't assigned within the short wait. Prints a
   * consistent "<label> Gateway ready at <hostname>" success line (and a follow-up address
   * line, when available) so every dedicated-gateway addon reports the same way.
   * @param {string} label - human-readable name for the success log (e.g. 'ArgoCD', 'skygate')
   * @returns {Promise<?string>} the assigned LoadBalancer address, or null if not yet available
   */
  static async install({
    name,
    namespace,
    hostname,
    hostnames,
    label,
    gatewayClassName,
    clusterIssuer,
    includeHttpListener = false,
    spinner = null,
  }) {
    const hosts = hostnames ?? [hostname];
    const gateway = this.build({
      name,
      namespace,
      hostname,
      hostnames,
      gatewayClassName,
      clusterIssuer,
      includeHttpListener,
    });
    await KubernetesHelper.applyYaml(yaml.dump(gateway, { lineWidth: -1, indent: 2 }), spinner);

    await KubernetesHelper.waitForDeployment(namespace, name, 300, spinner);

    try {
      await KubernetesHelper.kubectl([
        'annotate',
        'service',
        name,
        '-n',
        namespace,
        // external-dns accepts a comma-separated list for a Service fronting multiple hostnames.
        `external-dns.kubernetes.io/hostname=${hosts.join(',')}`,
        '--overwrite',
      ]);
    } catch {
      Logger.warn(`Could not annotate Service ${name} for external-dns`);
    }

    let address = null;
    try {
      address = await KubernetesHelper.getLoadBalancerAddress(namespace, name, 60);
    } catch {
      Logger.warn(`LoadBalancer address for ${name} not yet assigned`);
    }

    const hostsLabel = hosts.join(', ');
    if (spinner) spinner.succeed(`${label} Gateway ready at ${hostsLabel}`);
    else Logger.success(`${label} Gateway ready at ${hostsLabel}`);
    if (address) Logger.success(`${label} Gateway address: ${address}`);

    return address;
  }

  /**
   * Everything `cleanup()` deletes: the Gateway itself plus each listener's
   * gateway-shim-issued Certificate and its Secret (Certificate first, so cert-manager can't
   * re-issue the Secret before it's removed too - neither is left to owner-reference cascade,
   * which a default cert-manager install doesn't set on the Secret) - unless `force: false` is
   * passed explicitly, in which case none of it is deleted. `force` defaults to `true` here so
   * every caller that doesn't pass it keeps this helper's original full-removal behavior -
   * walkthrough/usecase features that want the interactive `clean` CLI's "skip by default"
   * semantics pass `force: this.force` explicitly instead. Both are costly to recreate: a real
   * ACME/DNS-01 issuer (the default here) is slow and rate-limited to re-issue, and a
   * deleted-then-recreated Gateway gets a new LoadBalancer IP, re-triggering external-dns'
   * delete+create cycle and the DNS propagation delay that comes with it - leaving both in
   * place when force is false lets a re-deploy reuse them.
   * @returns {Array<{kind: string, name: string}>}
   */
  static cleanupTargets({ name, hostname, hostnames, force = true }) {
    if (!force) return [];

    const hosts = hostnames ?? [hostname];
    const targets = [{ kind: 'Gateway', name }];
    hosts.forEach((_host, i) => {
      const secretName = `${name}${this.listenerSuffix(hosts, i)}-tls`;
      targets.push({ kind: 'Certificate', name: secretName }, { kind: 'Secret', name: secretName });
    });
    return targets;
  }

  /** Deletes the dedicated Gateway and its TLS Certificates/Secrets, unless `force: false` is passed (see `cleanupTargets`). */
  static async cleanup({ name, namespace, hostname, hostnames, force = true }) {
    for (const target of this.cleanupTargets({ name, hostname, hostnames, force })) {
      await KubernetesHelper.kubectl(
        ['delete', target.kind, target.name, '-n', namespace, '--ignore-not-found=true'],
        {
          ignoreError: true,
        },
      );
    }
  }
}
