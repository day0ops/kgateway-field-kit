import { test, expect, describe } from 'bun:test';
import { PortalGrpcCatalogFeature } from '../../features/portal-grpc-catalog/index.js';

describe('PortalGrpcCatalogFeature.buildApiDoc', () => {
  test('hand-authors an OpenAPI doc for the transcoded GetFlightStatus endpoint', () => {
    const feature = new PortalGrpcCatalogFeature('portal-grpc-catalog', {
      namespace: 'portal-api',
    });
    const doc = feature.buildApiDoc();
    expect(doc.kind).toBe('ApiDoc');
    expect(doc.metadata).toEqual({
      name: 'skygate-flight-lookup-openapi',
      namespace: 'portal-api',
    });
    expect(doc.spec.source.manual.content).toContain('/v1/lookup/{flight_id}/status');
    expect(doc.spec.source.manual.content).toContain('operationId: getFlightStatus');
  });

  test("servedBy matches routing-transcoding's own HTTPRoute backendRef", () => {
    const feature = new PortalGrpcCatalogFeature('portal-grpc-catalog', {
      namespace: 'portal-api',
    });
    const doc = feature.buildApiDoc();
    expect(doc.spec.servedBy).toEqual({ name: 'skygate', port: 9090 });
  });
});

describe('PortalGrpcCatalogFeature.buildApiProduct', () => {
  test("targets routing-transcoding's HTTPRoute, labeled as transcoded gRPC", () => {
    const feature = new PortalGrpcCatalogFeature('portal-grpc-catalog', {
      namespace: 'portal-api',
    });
    const product = feature.buildApiProduct();
    expect(product.kind).toBe('ApiProduct');
    expect(product.spec.id).toBe('skygate-flight-lookup');
    expect(product.spec.displayName).toContain('gRPC transcoding');
    expect(product.spec.customMetadata).toEqual({ imageURL: '/images/flight-lookup.webp' });
    expect(product.spec.versions[0].targetRefs[0]).toEqual({
      group: 'gateway.networking.k8s.io',
      kind: 'HTTPRoute',
      name: 'routing-transcoding',
      apiDocSelectors: [{ name: 'skygate-flight-lookup-openapi', namespace: 'portal-api' }],
    });
  });
});

describe('PortalGrpcCatalogFeature.buildReferenceGrant', () => {
  test("uses a name distinct from portal-api's own grant", () => {
    const feature = new PortalGrpcCatalogFeature('portal-grpc-catalog', {
      namespace: 'portal-api',
    });
    const grant = feature.buildReferenceGrant();
    expect(grant.metadata.name).toBe('portal-grpc-catalog-product-access');
    expect(grant.metadata.name).not.toBe('portal-api-product-access');
    expect(grant.spec.to).toEqual([
      { group: 'portal.solo.io', kind: 'ApiProduct', name: 'portal-grpc-catalog-product' },
    ]);
  });
});

describe('PortalGrpcCatalogFeature.deploy (dry run)', () => {
  test('renders exactly three documents: ApiDoc, ApiProduct, ReferenceGrant', async () => {
    const feature = new PortalGrpcCatalogFeature('portal-grpc-catalog', { dryRun: true });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(3);
    expect(feature._dryRunYaml[0]).toContain('kind: ApiDoc');
    expect(feature._dryRunYaml[1]).toContain('kind: ApiProduct');
    expect(feature._dryRunYaml[2]).toContain('kind: ReferenceGrant');
  });
});
