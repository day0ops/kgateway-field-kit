import { test, expect, describe } from 'bun:test';
import { ResponseTransformationFeature } from '../../features/response-transformation/index.js';

describe('ResponseTransformationFeature.buildTrafficPolicy', () => {
  test('targets the given route, adds a response header, and injects a field into the JSON body', () => {
    const feature = new ResponseTransformationFeature('response-transformation', {
      targetRouteName: 'routing-basic',
    });
    const policy = feature.buildTrafficPolicy();

    expect(policy.kind).toBe('EnterpriseKgatewayTrafficPolicy');
    expect(policy.metadata.name).toBe('response-transformation');
    expect(policy.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'routing-basic' },
    ]);

    const { response } = policy.spec.transformation;
    expect(response.add).toEqual([{ name: 'X-Transformed-By', value: 'kgateway' }]);
    expect(response.body).toEqual({
      parseAs: 'AsJson',
      value: '{"version": "{{ version }}", "color": "{{ color }}", "poweredBy": "kgateway"}',
    });
  });

  test('config overrides the header name/value', () => {
    const feature = new ResponseTransformationFeature('response-transformation', {
      targetRouteName: 'routing-basic',
      headerName: 'X-Demo',
      headerValue: 'custom',
    });
    const policy = feature.buildTrafficPolicy();
    expect(policy.spec.transformation.response.add).toEqual([{ name: 'X-Demo', value: 'custom' }]);
  });
});

describe('ResponseTransformationFeature.validate', () => {
  test('throws when targetRouteName is missing', () => {
    const feature = new ResponseTransformationFeature('response-transformation', {});
    expect(() => feature.validate()).toThrow(/targetRouteName/);
  });

  test('passes when targetRouteName is set', () => {
    const feature = new ResponseTransformationFeature('response-transformation', {
      targetRouteName: 'routing-basic',
    });
    expect(feature.validate()).toBe(true);
  });
});

describe('ResponseTransformationFeature.deploy (dry run)', () => {
  test('renders exactly one EnterpriseKgatewayTrafficPolicy document', async () => {
    const feature = new ResponseTransformationFeature('response-transformation', {
      targetRouteName: 'routing-basic',
      dryRun: true,
    });
    await feature.deploy();
    expect(feature._dryRunYaml).toHaveLength(1);
    expect(feature._dryRunYaml[0]).toContain('kind: EnterpriseKgatewayTrafficPolicy');
    expect(feature._dryRunYaml[0]).toContain('X-Transformed-By');
  });
});

describe('ResponseTransformationFeature.cleanup', () => {
  test('deletes the EnterpriseKgatewayTrafficPolicy by name', async () => {
    const feature = new ResponseTransformationFeature('response-transformation', {
      targetRouteName: 'routing-basic',
    });
    let deleted = null;
    feature.deleteResource = async (kind, name) => {
      deleted = { kind, name };
    };
    await feature.cleanup();
    expect(deleted).toEqual({
      kind: 'EnterpriseKgatewayTrafficPolicy',
      name: 'response-transformation',
    });
  });
});
