import { test, expect } from 'bun:test';
import { titleCase } from '../../src/lib/runbook-adapters/titles.js';

test('titleCase keeps acronyms in their usual spelling', () => {
  expect(titleCase('auth-jwt')).toBe('Auth JWT');
  expect(titleCase('routing-grpc')).toBe('Routing gRPC');
  expect(titleCase('portal-api-key')).toBe('Portal API Key');
  expect(titleCase('routing-mtls-multi-tenant')).toBe('Routing mTLS Multi Tenant');
  expect(titleCase('observability-chaos')).toBe('Observability Chaos');
});
