import { test, expect, describe } from 'bun:test';
import { validateAgainstCrd } from './crd-schema.js';

function listenerPolicy(clientCertificateValidation) {
  return {
    apiVersion: 'gateway.kgateway.dev/v1alpha1',
    kind: 'ListenerPolicy',
    metadata: { name: 'x', namespace: 'y' },
    spec: {
      targetRefs: [{ group: 'gateway.networking.k8s.io', kind: 'Gateway', name: 'gw' }],
      default: { clientCertificateValidation },
    },
  };
}

describe('validateAgainstCrd', () => {
  test('accepts a valid resource', () => {
    const errors = validateAgainstCrd(
      listenerPolicy({
        mode: 'Require',
        caCertificateRefs: [{ name: 'ca', kind: 'Secret', group: '' }],
      }),
    );
    expect(errors).toEqual([]);
  });

  test('rejects an enum value the CRD does not allow', () => {
    const errors = validateAgainstCrd(
      listenerPolicy({ mode: 'AllowValidOnly', caCertificateRefs: [{ name: 'ca' }] }),
    );
    expect(errors.some(e => e.includes('mode') && e.includes('AllowValidOnly'))).toBe(true);
  });

  test('rejects a missing required field', () => {
    const errors = validateAgainstCrd(listenerPolicy({ mode: 'Require' }));
    expect(errors).toContain(
      "ListenerPolicy.spec.default.clientCertificateValidation: missing required field 'caCertificateRefs'",
    );
  });

  test('rejects an unknown field', () => {
    const errors = validateAgainstCrd(
      listenerPolicy({ mode: 'Require', caCertificateRefs: [{ name: 'ca' }], bogus: true }),
    );
    expect(errors).toContain(
      'ListenerPolicy.spec.default.clientCertificateValidation.bogus: unknown field',
    );
  });

  test('rejects a wrong type', () => {
    const errors = validateAgainstCrd(listenerPolicy({ mode: 'Require', caCertificateRefs: 'ca' }));
    expect(errors).toContain(
      'ListenerPolicy.spec.default.clientCertificateValidation.caCertificateRefs: expected array, got string',
    );
  });

  test('throws for an apiVersion group that does not match the CRD', () => {
    expect(() =>
      validateAgainstCrd({
        ...listenerPolicy({}),
        apiVersion: 'gateway.networking.k8s.io/v1alpha1',
      }),
    ).toThrow(/group/);
  });
});
