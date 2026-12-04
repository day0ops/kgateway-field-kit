import { test, expect, describe } from 'bun:test';
import { FeatureManager } from '../../src/lib/feature.js';
import { RoutingGrpcFeature } from '../../features/routing-grpc/index.js';

describe('RoutingGrpcFeature.buildGrpcRoute', () => {
  test('targets the FlightOpsService gRPC method on the skygate backend', () => {
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    const feature = new RoutingGrpcFeature('routing-grpc', { backendName: 'skygate' });
    const route = feature.buildGrpcRoute();

    expect(route.kind).toBe('GRPCRoute');
    expect(route.spec.rules[0].matches[0].method.service).toBe('skygate.ops.v1.FlightOpsService');
    expect(route.spec.rules[0].backendRefs).toEqual([{ name: 'skygate', port: 9090 }]);
  });
});

describe('RoutingGrpcFeature.buildHttpRoute', () => {
  test('matches a path prefix and a demo header on the same skygate backend', () => {
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    const feature = new RoutingGrpcFeature('routing-grpc', {
      backendName: 'skygate',
      hostname: 'grpc.example.com',
    });
    const route = feature.buildHttpRoute();

    expect(route.kind).toBe('HTTPRoute');
    expect(route.spec.hostnames).toEqual(['grpc.example.com']);
    expect(route.spec.rules[0].matches[0].path).toEqual({ type: 'PathPrefix', value: '/v1' });
    expect(route.spec.rules[0].backendRefs).toEqual([{ name: 'skygate', port: 8080 }]);
  });
});

describe('RoutingGrpcFeature.deploy (dry run)', () => {
  test('renders one GRPCRoute document and one HTTPRoute document', async () => {
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    const feature = new RoutingGrpcFeature('routing-grpc', {
      backendName: 'skygate',
      dryRun: true,
    });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(2);
    expect(feature._dryRunYaml[0]).toContain('kind: GRPCRoute');
    expect(feature._dryRunYaml[1]).toContain('kind: HTTPRoute');
  });
});
