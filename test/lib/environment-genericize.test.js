import { test, expect, describe } from 'bun:test';
import { EnvironmentManager } from '../../src/lib/environment.js';

function sampleEnv() {
  return {
    apiVersion: 'kgateway.demo/v1',
    kind: 'Environment',
    metadata: { name: 'local' },
    spec: {
      domains: {
        core: { keycloak: 'keycloak.kgw.lab.day0ops.com' },
        app: { skygate: 'skygate.kgw.lab.day0ops.com' },
      },
      images: { skygate: { skygate: 'private-registry/skygate:v1' } },
      dns: {
        provider: 'cloudflare',
        childZone: 'kgw.lab',
        parentZone: { domain: 'day0ops.com', hostedZoneId: 'Z0123456789EXAMPLE' },
        txtOwnerId: 'kgw-demo-local',
      },
      addons: { telemetry: { 'kube-prom-stack': { version: '93.1.1' } } },
    },
  };
}

describe('EnvironmentManager.genericizeForRunbook', () => {
  test('replaces every domains/images leaf with a ${PATH} placeholder', () => {
    const { genericized } = EnvironmentManager.genericizeForRunbook(sampleEnv());
    expect(genericized.spec.domains.core.keycloak).toBe('${DOMAINS_CORE_KEYCLOAK}');
    expect(genericized.spec.domains.app.skygate).toBe('${DOMAINS_APP_SKYGATE}');
    expect(genericized.spec.images.skygate.skygate).toBe('${IMAGES_SKYGATE_SKYGATE}');
  });

  test('leaves spec.addons and other non-identity-revealing subtrees untouched', () => {
    const { genericized } = EnvironmentManager.genericizeForRunbook(sampleEnv());
    expect(genericized.spec.addons.telemetry['kube-prom-stack'].version).toBe('93.1.1');
  });

  test('genericizes spec.dns.parentZone (recursively), childZone, and txtOwnerId', () => {
    const { genericized, mapping } = EnvironmentManager.genericizeForRunbook(sampleEnv());
    expect(genericized.spec.dns.parentZone.domain).toBe('${DNS_PARENTZONE_DOMAIN}');
    expect(genericized.spec.dns.parentZone.hostedZoneId).toBe('${DNS_PARENTZONE_HOSTEDZONEID}');
    expect(genericized.spec.dns.childZone).toBe('${DNS_CHILDZONE}');
    expect(genericized.spec.dns.txtOwnerId).toBe('${DNS_TXTOWNERID}');
    expect(mapping).toContainEqual({
      placeholder: '${DNS_PARENTZONE_DOMAIN}',
      value: 'day0ops.com',
      path: 'dns.parentZone.domain',
    });
    expect(mapping).toContainEqual({
      placeholder: '${DNS_TXTOWNERID}',
      value: 'kgw-demo-local',
      path: 'dns.txtOwnerId',
    });
  });

  test('leaves spec.dns.provider untouched (provider enum, not identity-revealing)', () => {
    const { genericized } = EnvironmentManager.genericizeForRunbook(sampleEnv());
    expect(genericized.spec.dns.provider).toBe('cloudflare');
  });

  test('returns a placeholder -> real value mapping', () => {
    const { mapping } = EnvironmentManager.genericizeForRunbook(sampleEnv());
    expect(mapping).toContainEqual({
      placeholder: '${DOMAINS_APP_SKYGATE}',
      value: 'skygate.kgw.lab.day0ops.com',
      path: 'domains.app.skygate',
    });
  });

  test('does not mutate the original env object', () => {
    const env = sampleEnv();
    EnvironmentManager.genericizeForRunbook(env);
    expect(env.spec.domains.app.skygate).toBe('skygate.kgw.lab.day0ops.com');
  });

  test('resolveAllTemplates against the genericized env substitutes the placeholder, not the real value', () => {
    const { genericized } = EnvironmentManager.genericizeForRunbook(sampleEnv());
    const doc = { hostname: '{{env.domains.app.skygate}}' };
    const resolved = EnvironmentManager.resolveAllTemplates(doc, genericized, null);
    expect(resolved.hostname).toBe('${DOMAINS_APP_SKYGATE}');
  });

  test('two references to the same path resolve to the identical placeholder', () => {
    const { genericized } = EnvironmentManager.genericizeForRunbook(sampleEnv());
    const a = EnvironmentManager.resolveTemplate('{{env.domains.app.skygate}}', genericized);
    const b = EnvironmentManager.resolveTemplate('{{env.domains.app.skygate}}', genericized);
    expect(a).toBe(b);
  });
});

describe('EnvironmentManager.genericizeInfraStateForRunbook', () => {
  function sampleInfraState() {
    return {
      status: {
        provisioned: true,
        clusters: [
          {
            name: 'demo',
            context: 'demo-ctx',
            cluster: 'demo-cluster',
            kubeconfig: '/home/se/._output/infra/eks/kubeconfig/demo',
            provisioned: true,
            iam: { albControllerRoleArn: 'arn:aws:iam::123456789012:role/alb-controller' },
            network: { natGatewayIp: '203.0.113.7' },
          },
        ],
      },
    };
  }

  test('replaces every cluster leaf except name with an ${INFRA_CLUSTERS_<NAME>_...} placeholder', () => {
    const { genericized } = EnvironmentManager.genericizeInfraStateForRunbook(sampleInfraState());
    const [cluster] = genericized.status.clusters;
    expect(cluster.name).toBe('demo');
    expect(cluster.provisioned).toBe(true);
    expect(cluster.context).toBe('${INFRA_CLUSTERS_DEMO_CONTEXT}');
    expect(cluster.cluster).toBe('${INFRA_CLUSTERS_DEMO_CLUSTER}');
    expect(cluster.kubeconfig).toBe('${INFRA_CLUSTERS_DEMO_KUBECONFIG}');
    expect(cluster.iam.albControllerRoleArn).toBe(
      '${INFRA_CLUSTERS_DEMO_IAM_ALBCONTROLLERROLEARN}',
    );
    expect(cluster.network.natGatewayIp).toBe('${INFRA_CLUSTERS_DEMO_NETWORK_NATGATEWAYIP}');
  });

  test('returns mapping entries in the same {placeholder, value, path} shape as genericizeForRunbook', () => {
    const { mapping } = EnvironmentManager.genericizeInfraStateForRunbook(sampleInfraState());
    expect(mapping).toContainEqual({
      placeholder: '${INFRA_CLUSTERS_DEMO_CLUSTER}',
      value: 'demo-cluster',
      path: 'infra.clusters.demo.cluster',
    });
  });

  test('{{infra.clusters.<name>.*}} templates still resolve, to the placeholder', () => {
    const { genericized } = EnvironmentManager.genericizeInfraStateForRunbook(sampleInfraState());
    const env = { metadata: { name: 'x' }, spec: {} };
    expect(
      EnvironmentManager.resolveTemplate(
        '{{infra.clusters.demo.iam.albControllerRoleArn}}',
        env,
        genericized,
      ),
    ).toBe('${INFRA_CLUSTERS_DEMO_IAM_ALBCONTROLLERROLEARN}');
  });

  test('does not mutate the original infra state, and passes null through', () => {
    const state = sampleInfraState();
    EnvironmentManager.genericizeInfraStateForRunbook(state);
    expect(state.status.clusters[0].cluster).toBe('demo-cluster');
    expect(EnvironmentManager.genericizeInfraStateForRunbook(null)).toEqual({
      genericized: null,
      mapping: [],
    });
  });
});

describe('EnvironmentManager.genericizeForRunbook maintainer-owned values', () => {
  test('replaces the ACME email, AWS region and GitOps repo URL with placeholders', () => {
    const env = {
      spec: {
        acme: { email: 'owner@example.org' },
        aws: { region: 'ap-southeast-2' },
        gitops: { repoURL: 'https://github.com/owner/repo', targetRevision: 'main' },
      },
    };
    const { genericized, mapping } = EnvironmentManager.genericizeForRunbook(env);
    expect(genericized.spec.acme.email).toBe('${ACME_EMAIL}');
    expect(genericized.spec.aws.region).toBe('${AWS_REGION}');
    expect(genericized.spec.gitops.repoURL).toBe('${GITOPS_REPOURL}');
    expect(genericized.spec.gitops.targetRevision).toBe('main');
    expect(mapping.map(m => m.path)).toEqual(['acme.email', 'aws.region', 'gitops.repoURL']);
  });
});
