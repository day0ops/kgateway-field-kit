import { test, expect, describe } from 'bun:test';
import yaml from 'js-yaml';
import { envVarsFor, generate, cleanup } from '../../addons/dev-portal/runbook.js';

const OCI_REGISTRY = 'oci://us-docker.pkg.dev/solo-public/enterprise-kgateway/charts';

/** Parses every fenced ```yaml block in rendered markdown into its individual resource documents. */
function extractYamlDocs(md) {
  return [...md.matchAll(/```yaml\n([\s\S]*?)```/g)].flatMap(m => yaml.loadAll(m[1]));
}

describe('addons/dev-portal/runbook.js', () => {
  test('envVarsFor declares no addon-specific required env vars (license comes from the install section)', () => {
    expect(envVarsFor({})).toEqual([]);
  });

  test('generate includes portal-crds and portal chart installs from the same OCI registry as kgateway', async () => {
    const md = await generate({
      namespace: 'kgateway-system',
      version: '2.4.0',
      ociRegistry: 'oci://us-docker.pkg.dev/solo-public/enterprise-kgateway/charts',
    });
    expect(md).toContain(
      'oci://us-docker.pkg.dev/solo-public/enterprise-kgateway/charts/portal-crds',
    );
    expect(md).toContain('oci://us-docker.pkg.dev/solo-public/enterprise-kgateway/charts/portal');
  });

  test('generate references the exported DEV_PORTAL_VERSION env var instead of hardcoding the resolved version', async () => {
    const md = await generate({
      namespace: 'kgateway-system',
      version: '2.4.0',
      ociRegistry: OCI_REGISTRY,
    });
    expect(md).toContain('--version ${DEV_PORTAL_VERSION}');
    expect(md).not.toContain('--version 2.4.0');
  });

  test('cleanup uninstalls both portal and portal-crds', () => {
    const md = cleanup({ namespace: 'kgateway-system' });
    expect(md).toContain('helm uninstall portal -n kgateway-system');
    expect(md).toContain('helm uninstall portal-crds -n kgateway-system');
  });

  test('generate includes the Portal and PortalParameters resources with the expected shape, and no HTTPRoute without a hostname', async () => {
    const md = await generate({
      namespace: 'kgateway-system',
      version: '2.4.0',
      ociRegistry: OCI_REGISTRY,
    });
    const docs = extractYamlDocs(md);

    const portalParameters = docs.find(d => d.kind === 'PortalParameters');
    expect(portalParameters.metadata).toEqual({
      name: 'dev-portal-params',
      namespace: 'kgateway-system',
    });
    expect(portalParameters.spec).toEqual({});

    const portal = docs.find(d => d.kind === 'Portal');
    expect(portal.metadata).toEqual({ name: 'dev-portal', namespace: 'kgateway-system' });
    expect(portal.spec).toEqual({
      parametersRef: { name: 'dev-portal-params' },
      visibility: { public: true },
      apiProductRefs: [{ name: '*', namespace: '*' }],
    });

    expect(docs.some(d => d.kind === 'HTTPRoute')).toBe(false);
  });

  test('generate includes the portal HTTPRoute when hostname is set, but no JWT resources without keycloakRealmUrl', async () => {
    const md = await generate({
      namespace: 'kgateway-system',
      version: '2.4.0',
      ociRegistry: OCI_REGISTRY,
      hostname: '${DOMAINS_CORE_PORTAL}',
    });
    const docs = extractYamlDocs(md);

    const httpRoute = docs.find(d => d.kind === 'HTTPRoute');
    expect(httpRoute.metadata).toEqual({ name: 'portal', namespace: 'kgateway-system' });
    expect(httpRoute.spec.hostnames).toEqual(['${DOMAINS_CORE_PORTAL}']);
    expect(httpRoute.spec.rules).toEqual([
      {
        matches: [{ path: { type: 'PathPrefix', value: '/v1' } }],
        backendRefs: [{ name: 'portal-dev-portal', namespace: 'kgateway-system', port: 8080 }],
      },
    ]);

    expect(docs.some(d => d.kind === 'GatewayExtension')).toBe(false);
    expect(docs.some(d => d.kind === 'EnterpriseKgatewayTrafficPolicy')).toBe(false);
    expect(docs.some(d => d.kind === 'ReferenceGrant')).toBe(false);
  });

  test('generate includes the JWT GatewayExtension/TrafficPolicy/ReferenceGrant trio with correct per-resource namespaces when hostname and keycloakRealmUrl are both set', async () => {
    const md = await generate({
      namespace: 'kgateway-system',
      version: '2.4.0',
      ociRegistry: OCI_REGISTRY,
      hostname: '${DOMAINS_CORE_PORTAL}',
      keycloakRealmUrl: 'https://${DOMAINS_CORE_KEYCLOAK}/realms/demo',
    });
    const docs = extractYamlDocs(md);

    const gatewayExtension = docs.find(d => d.kind === 'GatewayExtension');
    expect(gatewayExtension.metadata).toEqual({
      name: 'dev-portal-jwt-keycloak',
      namespace: 'kgateway-system',
    });
    expect(gatewayExtension.spec.jwt.providers[0].issuer).toBe(
      'https://${DOMAINS_CORE_KEYCLOAK}/realms/demo',
    );
    expect(gatewayExtension.spec.jwt.providers[0].jwks.remote.url).toBe(
      'https://${DOMAINS_CORE_KEYCLOAK}/realms/demo/protocol/openid-connect/certs',
    );
    expect(gatewayExtension.spec.jwt.providers[0].jwks.remote.backendRef).toEqual({
      name: 'keycloak',
      namespace: 'keycloak',
      port: 8080,
    });

    // This is exactly the field a prior self-review found missing: without namespace: 'kgateway-system'
    // here, the real chart's targetRef couldn't resolve the same-namespace-only HTTPRoute it targets.
    const trafficPolicy = docs.find(d => d.kind === 'EnterpriseKgatewayTrafficPolicy');
    expect(trafficPolicy.metadata).toEqual({
      name: 'dev-portal-jwt',
      namespace: 'kgateway-system',
    });
    expect(trafficPolicy.spec).toEqual({
      targetRefs: [{ group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'portal' }],
      jwtAuth: { extensionRef: { name: 'dev-portal-jwt-keycloak' } },
    });

    const referenceGrant = docs.find(d => d.kind === 'ReferenceGrant');
    expect(referenceGrant.metadata).toEqual({
      name: 'dev-portal-jwt-keycloak-jwks',
      namespace: 'keycloak',
    });
    expect(referenceGrant.spec).toEqual({
      from: [
        { group: 'gateway.kgateway.dev', kind: 'GatewayExtension', namespace: 'kgateway-system' },
      ],
      to: [{ group: '', kind: 'Service', name: 'keycloak' }],
    });
  });
});
