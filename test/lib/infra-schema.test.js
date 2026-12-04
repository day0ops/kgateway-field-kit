import { test, expect, describe } from 'bun:test';
import { InfraSchema } from '../../src/lib/infra-schema.js';

function baseInfra(spec = {}) {
  return {
    apiVersion: 'kgateway.demo/v1',
    kind: 'InfraProfile',
    metadata: { name: 'test-infra' },
    spec: { provider: 'eks', clusters: [{ name: 'demo', role: 'management' }], ...spec },
  };
}

describe('InfraSchema.validate', () => {
  test('a well-formed eks profile is valid', () => {
    const { valid, errors } = InfraSchema.validate(baseInfra());
    expect(valid).toBe(true);
    expect(errors).toEqual([]);
  });

  test('missing apiVersion is invalid', () => {
    const doc = baseInfra();
    delete doc.apiVersion;
    const { valid, errors } = InfraSchema.validate(doc);
    expect(valid).toBe(false);
    expect(errors.some(e => e.includes('apiVersion'))).toBe(true);
  });

  test('an unsupported provider is invalid', () => {
    const { valid, errors } = InfraSchema.validate(baseInfra({ provider: 'gke' }));
    expect(valid).toBe(false);
    expect(errors.some(e => e.includes('Invalid provider'))).toBe(true);
  });

  test('duplicate cluster names are invalid', () => {
    const doc = baseInfra({
      clusters: [
        { name: 'demo', role: 'management' },
        { name: 'demo', role: 'workload' },
      ],
    });
    const { valid, errors } = InfraSchema.validate(doc);
    expect(valid).toBe(false);
    expect(errors.some(e => e.includes('Duplicate cluster name'))).toBe(true);
  });

  test('an invalid cluster role is invalid', () => {
    const doc = baseInfra({ clusters: [{ name: 'demo', role: 'bogus' }] });
    const { valid, errors } = InfraSchema.validate(doc);
    expect(valid).toBe(false);
    expect(errors.some(e => e.includes('Invalid role'))).toBe(true);
  });

  test('an empty clusters array is invalid', () => {
    const { valid, errors } = InfraSchema.validate(baseInfra({ clusters: [] }));
    expect(valid).toBe(false);
    expect(errors.some(e => e.includes('clusters') && e.includes('at least one'))).toBe(true);
  });
});

describe('InfraSchema accessors', () => {
  test('getManagementCluster finds the cluster with role management', () => {
    expect(InfraSchema.getManagementCluster(baseInfra()).name).toBe('demo');
  });

  test('getManagementCluster returns null when none has that role', () => {
    const doc = baseInfra({ clusters: [{ name: 'demo', role: 'workload' }] });
    expect(InfraSchema.getManagementCluster(doc)).toBe(null);
  });

  test('getEnvironment reads spec.environment', () => {
    const doc = baseInfra({ environment: 'aws-dev' });
    expect(InfraSchema.getEnvironment(doc)).toBe('aws-dev');
  });
});
