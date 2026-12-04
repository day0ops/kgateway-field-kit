import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FeatureManager } from '../../src/lib/feature.js';
import { RoutingTranscodingFeature } from '../../features/routing-transcoding/index.js';

describe('RoutingTranscodingFeature', () => {
  let tmpDir;
  let descriptorPath;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'kgw-transcoding-test-'));
    descriptorPath = join(tmpDir, 'fake.descriptor');
    writeFileSync(descriptorPath, Buffer.from('fake-descriptor-bytes'));
    FeatureManager.setGatewayRef({ name: 'kgw-gateway', namespace: 'kgateway-system' });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('buildConfigMap base64-encodes the descriptor file at the given path', () => {
    const feature = new RoutingTranscodingFeature('routing-transcoding', { descriptorPath });
    const configMap = feature.buildConfigMap();
    expect(configMap.kind).toBe('ConfigMap');
    expect(configMap.binaryData.descriptor).toBe(
      Buffer.from('fake-descriptor-bytes').toString('base64'),
    );
  });

  test('buildHttpRoute matches the /v1/lookup path prefix and targets the backend gRPC port', () => {
    const feature = new RoutingTranscodingFeature('routing-transcoding', {
      descriptorPath,
      backendName: 'skygate',
    });
    const route = feature.buildHttpRoute();
    expect(route.kind).toBe('HTTPRoute');
    expect(route.spec.rules[0].matches[0].path).toEqual({
      type: 'PathPrefix',
      value: '/v1/lookup',
    });
    expect(route.spec.rules[0].backendRefs).toEqual([{ name: 'skygate', port: 9090 }]);
  });

  test('buildTrafficPolicy references the ConfigMap and the FlightLookupService', () => {
    const feature = new RoutingTranscodingFeature('routing-transcoding', { descriptorPath });
    const policy = feature.buildTrafficPolicy();
    expect(policy.kind).toBe('EnterpriseKgatewayTrafficPolicy');
    expect(policy.spec.entGrpcJsonTranscoder.protoDescriptorConfigMap).toEqual({
      name: 'skygate-proto-descriptor',
      key: 'descriptor',
    });
    expect(policy.spec.entGrpcJsonTranscoder.services).toEqual([
      'skygate.lookup.v1.FlightLookupService',
    ]);
    expect(policy.spec.targetRefs[0].name).toBe('routing-transcoding');
  });

  test('deploy (dry run) renders exactly three documents: ConfigMap, HTTPRoute, TrafficPolicy', async () => {
    const feature = new RoutingTranscodingFeature('routing-transcoding', {
      descriptorPath,
      dryRun: true,
    });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(3);
    expect(feature._dryRunYaml[0]).toContain('kind: ConfigMap');
    expect(feature._dryRunYaml[1]).toContain('kind: HTTPRoute');
    expect(feature._dryRunYaml[2]).toContain('kind: EnterpriseKgatewayTrafficPolicy');
  });

  test('buildCorsTrafficPolicy allows the portal origin to call the transcoded route cross-origin', () => {
    const feature = new RoutingTranscodingFeature('routing-transcoding', {
      descriptorPath,
      namespace: 'routing-transcoding',
      portalOrigin: 'https://portal.example.com',
    });
    const policy = feature.buildCorsTrafficPolicy();
    expect(policy.kind).toBe('EnterpriseKgatewayTrafficPolicy');
    expect(policy.metadata).toEqual({
      name: 'routing-transcoding-cors',
      namespace: 'routing-transcoding',
    });
    expect(policy.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'routing-transcoding' },
    ]);
    expect(policy.spec.cors.allowOrigins).toEqual(['https://portal.example.com']);
    expect(policy.spec.cors.allowCredentials).toBe(true);
  });

  test('deploy (dry run) also renders the CORS TrafficPolicy when portalOrigin is configured', async () => {
    const feature = new RoutingTranscodingFeature('routing-transcoding', {
      descriptorPath,
      portalOrigin: 'https://portal.example.com',
      dryRun: true,
    });
    await feature.deploy();
    expect(feature._dryRunYaml.length).toBe(4);
    expect(feature._dryRunYaml[3]).toContain('kind: EnterpriseKgatewayTrafficPolicy');
  });
});
