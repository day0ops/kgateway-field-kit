import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { CertManagerFeature } from '../../addons/cert-manager/index.js';

describe('CertManagerFeature.validate', () => {
  let origToken;

  beforeEach(() => {
    origToken = process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_API_TOKEN;
  });

  afterEach(() => {
    if (origToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = origToken;
  });

  test('passes when letsencrypt is disabled, regardless of env', () => {
    const feature = new CertManagerFeature('cert-manager', {});
    expect(feature.validate()).toBe(true);
  });

  test('passes for the default (route53) provider with no credentials set', () => {
    const feature = new CertManagerFeature('cert-manager', {
      letsencrypt: { enabled: true, email: 'demo@solo.io' },
    });
    expect(feature.validate()).toBe(true);
  });

  test('throws for provider=cloudflare when CLOUDFLARE_API_TOKEN is unset', () => {
    const feature = new CertManagerFeature('cert-manager', {
      letsencrypt: { enabled: true, provider: 'cloudflare', email: 'demo@solo.io' },
    });
    expect(() => feature.validate()).toThrow(/CLOUDFLARE_API_TOKEN/);
  });

  test('passes for provider=cloudflare when CLOUDFLARE_API_TOKEN is set', () => {
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    const feature = new CertManagerFeature('cert-manager', {
      letsencrypt: { enabled: true, provider: 'cloudflare', email: 'demo@solo.io' },
    });
    expect(feature.validate()).toBe(true);
  });
});

describe('CertManagerFeature defaults', () => {
  test('defaults to the route53 provider, cert-manager namespace, and the pinned chart version', () => {
    const feature = new CertManagerFeature('cert-manager', {});
    expect(feature.letsencryptProvider).toBe('route53');
    expect(feature.certManagerNamespace).toBe('cert-manager');
    expect(feature.chartVersion).toBe('1.21.3');
  });

  test('config overrides defaults', () => {
    const feature = new CertManagerFeature('cert-manager', {
      namespace: 'custom-cm',
      version: '1.22.0',
    });
    expect(feature.certManagerNamespace).toBe('custom-cm');
    expect(feature.chartVersion).toBe('1.22.0');
  });

  test("defaults to the Let's Encrypt staging ACME server to avoid the production rate limit", () => {
    const feature = new CertManagerFeature('cert-manager', {
      letsencrypt: { enabled: true, email: 'demo@solo.io' },
    });
    expect(feature.letsencryptStaging).toBe(true);
  });

  test('uses the production ACME server only when staging is explicitly disabled', () => {
    const feature = new CertManagerFeature('cert-manager', {
      letsencrypt: { enabled: true, email: 'demo@solo.io', staging: false },
    });
    expect(feature.letsencryptStaging).toBe(false);
  });
});
