import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { ExternalDnsFeature } from '../../addons/external-dns/index.js';

describe('ExternalDnsFeature.validate', () => {
  let origToken;

  beforeEach(() => {
    origToken = process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_API_TOKEN;
  });

  afterEach(() => {
    if (origToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = origToken;
  });

  test('throws when domainFilter is missing', () => {
    const feature = new ExternalDnsFeature('external-dns', {});
    expect(() => feature.validate()).toThrow(/domainFilter/);
  });

  test('passes for the default (route53) provider with no credentials set', () => {
    const feature = new ExternalDnsFeature('external-dns', { domainFilter: 'example.com' });
    expect(feature.validate()).toBe(true);
  });

  test('throws for an unsupported provider', () => {
    const feature = new ExternalDnsFeature('external-dns', {
      domainFilter: 'example.com',
      provider: 'azure-dns',
    });
    expect(() => feature.validate()).toThrow(/not yet supported/);
  });

  test('throws for provider=cloudflare when CLOUDFLARE_API_TOKEN is unset', () => {
    const feature = new ExternalDnsFeature('external-dns', {
      domainFilter: 'example.com',
      provider: 'cloudflare',
    });
    expect(() => feature.validate()).toThrow(/CLOUDFLARE_API_TOKEN/);
  });

  test('passes for provider=cloudflare when CLOUDFLARE_API_TOKEN is set', () => {
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    const feature = new ExternalDnsFeature('external-dns', {
      domainFilter: 'example.com',
      provider: 'cloudflare',
    });
    expect(feature.validate()).toBe(true);
  });
});

describe('ExternalDnsFeature defaults', () => {
  test('defaults to route53, external-dns namespace, pinned version, unproxied cloudflare', () => {
    const feature = new ExternalDnsFeature('external-dns', { domainFilter: 'example.com' });
    expect(feature.provider).toBe('route53');
    expect(feature.namespace).toBe('external-dns');
    expect(feature.version).toBe('1.23.0');
    expect(feature.cloudflareProxied).toBe(false);
  });
});
