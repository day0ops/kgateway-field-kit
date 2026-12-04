import { test, expect, describe } from 'bun:test';
import { KubernetesHelper, Logger } from '../../src/lib/common.js';
import { DedicatedGateway } from '../../src/lib/dedicated-gateway.js';

describe('DedicatedGateway.build', () => {
  test('builds an HTTPS listener with cert-manager TLS annotation and certificateRef', () => {
    const gateway = DedicatedGateway.build({
      name: 'skygate-gateway',
      namespace: 'kgateway-system',
      hostname: 'skygate.kgw.lab.day0ops.com',
    });

    expect(gateway.kind).toBe('Gateway');
    expect(gateway.metadata.name).toBe('skygate-gateway');
    expect(gateway.metadata.annotations['cert-manager.io/cluster-issuer']).toBe('letsencrypt-dns');
    expect(gateway.spec.gatewayClassName).toBe('enterprise-kgateway');

    const listener = gateway.spec.listeners[0];
    expect(listener.port).toBe(443);
    expect(listener.protocol).toBe('HTTPS');
    expect(listener.hostname).toBe('skygate.kgw.lab.day0ops.com');
    expect(listener.tls).toEqual({
      mode: 'Terminate',
      certificateRefs: [{ name: 'skygate-gateway-tls' }],
    });
  });

  test('accepts an override gatewayClassName and clusterIssuer', () => {
    const gateway = DedicatedGateway.build({
      name: 'argocd-gateway',
      namespace: 'argocd',
      hostname: 'argocd.kgw.lab.day0ops.com',
      gatewayClassName: 'custom-class',
      clusterIssuer: 'custom-issuer',
    });

    expect(gateway.spec.gatewayClassName).toBe('custom-class');
    expect(gateway.metadata.annotations['cert-manager.io/cluster-issuer']).toBe('custom-issuer');
  });

  test('adds an http:80 listener ahead of https:443 when includeHttpListener is true', () => {
    const gateway = DedicatedGateway.build({
      name: 'skygate-gateway',
      namespace: 'kgateway-system',
      hostname: 'skygate.kgw.lab.day0ops.com',
      includeHttpListener: true,
    });

    expect(gateway.spec.listeners).toHaveLength(2);
    const [http, https] = gateway.spec.listeners;
    expect(http).toEqual({
      name: 'http',
      port: 80,
      protocol: 'HTTP',
      hostname: 'skygate.kgw.lab.day0ops.com',
      allowedRoutes: { namespaces: { from: 'All' } },
    });
    expect(https.port).toBe(443);
    expect(https.protocol).toBe('HTTPS');
  });

  test('builds a suffixed HTTPS listener per hostname when given an array', () => {
    const gateway = DedicatedGateway.build({
      name: 'skygate-gateway',
      namespace: 'kgateway-system',
      hostnames: ['skygate.kgw.lab.day0ops.com', 'skygate-api-portal.kgw.lab.day0ops.com'],
    });

    expect(gateway.spec.listeners).toHaveLength(2);
    const [first, second] = gateway.spec.listeners;
    expect(first).toEqual({
      name: 'https-0',
      port: 443,
      protocol: 'HTTPS',
      hostname: 'skygate.kgw.lab.day0ops.com',
      tls: { mode: 'Terminate', certificateRefs: [{ name: 'skygate-gateway-0-tls' }] },
      allowedRoutes: { namespaces: { from: 'All' } },
    });
    expect(second).toEqual({
      name: 'https-1',
      port: 443,
      protocol: 'HTTPS',
      hostname: 'skygate-api-portal.kgw.lab.day0ops.com',
      tls: { mode: 'Terminate', certificateRefs: [{ name: 'skygate-gateway-1-tls' }] },
      allowedRoutes: { namespaces: { from: 'All' } },
    });
  });

  test('prepends a suffixed http listener per hostname when both includeHttpListener and hostnames are given', () => {
    const gateway = DedicatedGateway.build({
      name: 'skygate-gateway',
      namespace: 'kgateway-system',
      hostnames: ['skygate.kgw.lab.day0ops.com', 'skygate-api-portal.kgw.lab.day0ops.com'],
      includeHttpListener: true,
    });

    expect(gateway.spec.listeners).toHaveLength(4);
    expect(gateway.spec.listeners.map(l => l.name)).toEqual([
      'http-0',
      'https-0',
      'http-1',
      'https-1',
    ]);
  });

  test('omits the http listener by default', () => {
    const gateway = DedicatedGateway.build({
      name: 'argocd-gateway',
      namespace: 'argocd',
      hostname: 'argocd.kgw.lab.day0ops.com',
    });
    expect(gateway.spec.listeners).toHaveLength(1);
    expect(gateway.spec.listeners[0].protocol).toBe('HTTPS');
  });
});

describe('DedicatedGateway.install', () => {
  test('applies the Gateway, waits for its proxy, annotates for DNS, and returns the LB address', async () => {
    const calls = [];
    const originalApplyYaml = KubernetesHelper.applyYaml;
    const originalWaitForDeployment = KubernetesHelper.waitForDeployment;
    const originalKubectl = KubernetesHelper.kubectl;
    const originalGetLoadBalancerAddress = KubernetesHelper.getLoadBalancerAddress;

    KubernetesHelper.applyYaml = async yamlContent => calls.push(['applyYaml', yamlContent]);
    KubernetesHelper.waitForDeployment = async (namespace, name) =>
      calls.push(['waitForDeployment', namespace, name]);
    KubernetesHelper.kubectl = async args => {
      calls.push(['kubectl', args]);
      return { stdout: '', exitCode: 0 };
    };
    KubernetesHelper.getLoadBalancerAddress = async (namespace, name) => {
      calls.push(['getLoadBalancerAddress', namespace, name]);
      return '10.0.2.201';
    };

    try {
      const address = await DedicatedGateway.install({
        name: 'skygate-gateway',
        namespace: 'kgateway-system',
        hostname: 'skygate.kgw.lab.day0ops.com',
        label: 'skygate',
      });

      expect(address).toBe('10.0.2.201');
      const names = calls.map(c => c[0]);
      expect(names).toEqual([
        'applyYaml',
        'waitForDeployment',
        'kubectl',
        'getLoadBalancerAddress',
      ]);
      expect(calls[0][1]).toContain('skygate.kgw.lab.day0ops.com');
      expect(calls[1]).toEqual(['waitForDeployment', 'kgateway-system', 'skygate-gateway']);
      const annotateArgs = calls[2][1];
      expect(annotateArgs).toContain('skygate-gateway');
      expect(annotateArgs).toContain(
        'external-dns.kubernetes.io/hostname=skygate.kgw.lab.day0ops.com',
      );
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
      KubernetesHelper.waitForDeployment = originalWaitForDeployment;
      KubernetesHelper.kubectl = originalKubectl;
      KubernetesHelper.getLoadBalancerAddress = originalGetLoadBalancerAddress;
    }
  });

  test('annotates for DNS with a comma-separated list, and reports all hostnames, when given an array', async () => {
    const calls = [];
    const originalApplyYaml = KubernetesHelper.applyYaml;
    const originalWaitForDeployment = KubernetesHelper.waitForDeployment;
    const originalKubectl = KubernetesHelper.kubectl;
    const originalGetLoadBalancerAddress = KubernetesHelper.getLoadBalancerAddress;
    const originalLoggerSuccess = Logger.success;

    KubernetesHelper.applyYaml = async () => {};
    KubernetesHelper.waitForDeployment = async () => {};
    KubernetesHelper.kubectl = async args => {
      calls.push(args);
      return { stdout: '', exitCode: 0 };
    };
    KubernetesHelper.getLoadBalancerAddress = async () => '10.0.2.201';
    const loggerCalls = [];
    Logger.success = message => loggerCalls.push(message);

    try {
      await DedicatedGateway.install({
        name: 'skygate-gateway',
        namespace: 'kgateway-system',
        hostnames: ['skygate.kgw.lab.day0ops.com', 'skygate-api-portal.kgw.lab.day0ops.com'],
        label: 'skygate',
      });

      expect(calls[0]).toContain(
        'external-dns.kubernetes.io/hostname=skygate.kgw.lab.day0ops.com,skygate-api-portal.kgw.lab.day0ops.com',
      );
      expect(loggerCalls[0]).toBe(
        'skygate Gateway ready at skygate.kgw.lab.day0ops.com, skygate-api-portal.kgw.lab.day0ops.com',
      );
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
      KubernetesHelper.waitForDeployment = originalWaitForDeployment;
      KubernetesHelper.kubectl = originalKubectl;
      KubernetesHelper.getLoadBalancerAddress = originalGetLoadBalancerAddress;
      Logger.success = originalLoggerSuccess;
    }
  });

  test('reports success via the given spinner, with a follow-up address line, when a spinner is given', async () => {
    const originalApplyYaml = KubernetesHelper.applyYaml;
    const originalWaitForDeployment = KubernetesHelper.waitForDeployment;
    const originalKubectl = KubernetesHelper.kubectl;
    const originalGetLoadBalancerAddress = KubernetesHelper.getLoadBalancerAddress;
    const originalLoggerSuccess = Logger.success;

    KubernetesHelper.applyYaml = async () => {};
    KubernetesHelper.waitForDeployment = async () => {};
    KubernetesHelper.kubectl = async () => ({ stdout: '', exitCode: 0 });
    KubernetesHelper.getLoadBalancerAddress = async () => '10.0.2.201';

    const spinnerCalls = [];
    const loggerCalls = [];
    const fakeSpinner = { succeed: message => spinnerCalls.push(message) };
    Logger.success = message => loggerCalls.push(message);

    try {
      await DedicatedGateway.install({
        name: 'argocd-gateway',
        namespace: 'argocd',
        hostname: 'argocd.kgw.lab.day0ops.com',
        label: 'ArgoCD',
        spinner: fakeSpinner,
      });

      expect(spinnerCalls).toEqual(['ArgoCD Gateway ready at argocd.kgw.lab.day0ops.com']);
      expect(loggerCalls).toEqual(['ArgoCD Gateway address: 10.0.2.201']);
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
      KubernetesHelper.waitForDeployment = originalWaitForDeployment;
      KubernetesHelper.kubectl = originalKubectl;
      KubernetesHelper.getLoadBalancerAddress = originalGetLoadBalancerAddress;
      Logger.success = originalLoggerSuccess;
    }
  });

  test('returns null and logs a warning when no LoadBalancer address is assigned yet', async () => {
    const originalApplyYaml = KubernetesHelper.applyYaml;
    const originalWaitForDeployment = KubernetesHelper.waitForDeployment;
    const originalKubectl = KubernetesHelper.kubectl;
    const originalGetLoadBalancerAddress = KubernetesHelper.getLoadBalancerAddress;

    KubernetesHelper.applyYaml = async () => {};
    KubernetesHelper.waitForDeployment = async () => {};
    KubernetesHelper.kubectl = async () => ({ stdout: '', exitCode: 0 });
    KubernetesHelper.getLoadBalancerAddress = async () => {
      throw new Error('Timeout waiting for LoadBalancer address');
    };

    try {
      const address = await DedicatedGateway.install({
        name: 'grafana-gateway',
        namespace: 'telemetry',
        hostname: 'grafana.kgw.lab.day0ops.com',
        label: 'Grafana',
      });
      expect(address).toBe(null);
    } finally {
      KubernetesHelper.applyYaml = originalApplyYaml;
      KubernetesHelper.waitForDeployment = originalWaitForDeployment;
      KubernetesHelper.kubectl = originalKubectl;
      KubernetesHelper.getLoadBalancerAddress = originalGetLoadBalancerAddress;
    }
  });
});

describe('DedicatedGateway.cleanup', () => {
  async function recordCleanup(options) {
    const calls = [];
    const originalKubectl = KubernetesHelper.kubectl;
    KubernetesHelper.kubectl = async (args, opts) => {
      calls.push({ args, options: opts });
      return { stdout: '', exitCode: 0 };
    };
    try {
      await DedicatedGateway.cleanup(options);
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }
    return calls;
  }

  test('deletes the Gateway, then its gateway-shim Certificate and Secret, ignoring not-found', async () => {
    const calls = await recordCleanup({ name: 'portal-gateway', namespace: 'kgateway-system' });
    expect(calls.map(c => c.args)).toEqual([
      ['delete', 'Gateway', 'portal-gateway', '-n', 'kgateway-system', '--ignore-not-found=true'],
      [
        'delete',
        'Certificate',
        'portal-gateway-tls',
        '-n',
        'kgateway-system',
        '--ignore-not-found=true',
      ],
      [
        'delete',
        'Secret',
        'portal-gateway-tls',
        '-n',
        'kgateway-system',
        '--ignore-not-found=true',
      ],
    ]);
    expect(calls.every(c => c.options.ignoreError)).toBe(true);
  });

  test('deletes one suffixed Certificate/Secret per hostname on a multi-hostname Gateway', async () => {
    const calls = await recordCleanup({ name: 'sni', namespace: 'ns', hostnames: ['a', 'b'] });
    expect(calls.map(c => `${c.args[1]}/${c.args[2]}`)).toEqual([
      'Gateway/sni',
      'Certificate/sni-0-tls',
      'Secret/sni-0-tls',
      'Certificate/sni-1-tls',
      'Secret/sni-1-tls',
    ]);
  });

  test('cleanupTargets names exactly the certificateRefs build() renders', () => {
    const gateway = DedicatedGateway.build({
      name: 'sni',
      namespace: 'ns',
      hostnames: ['a', 'b', 'c'],
    });
    const secretRefs = gateway.spec.listeners.map(l => l.tls.certificateRefs[0].name);
    const secretTargets = DedicatedGateway.cleanupTargets({
      name: 'sni',
      hostnames: ['a', 'b', 'c'],
    })
      .filter(t => t.kind === 'Secret')
      .map(t => t.name);
    expect(secretTargets).toEqual(secretRefs);
  });
});
