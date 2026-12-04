// test/lib/kgateway-resolve.test.js
import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { KgatewayManager } from '../../src/lib/kgateway.js';

describe('KgatewayManager.checkLicenseKey', () => {
  let origLicense;

  beforeEach(() => {
    origLicense = process.env.ENTERPRISE_KGATEWAY_LICENSE;
  });

  afterEach(() => {
    if (origLicense === undefined) delete process.env.ENTERPRISE_KGATEWAY_LICENSE;
    else process.env.ENTERPRISE_KGATEWAY_LICENSE = origLicense;
  });

  test('throws when the license env var is unset', () => {
    delete process.env.ENTERPRISE_KGATEWAY_LICENSE;
    expect(() => KgatewayManager.checkLicenseKey()).toThrow(/ENTERPRISE_KGATEWAY_LICENSE/);
  });

  test('does not throw when the license env var is set', () => {
    process.env.ENTERPRISE_KGATEWAY_LICENSE = 'test-license';
    expect(() => KgatewayManager.checkLicenseKey()).not.toThrow();
  });
});

describe('KgatewayManager.addLicenseKeyToHelmArgs', () => {
  test('appends --set-string licensing.licenseKey when the env var is set', () => {
    process.env.ENTERPRISE_KGATEWAY_LICENSE = 'my-secret-license';
    const args = ['upgrade', '-i'];
    KgatewayManager.addLicenseKeyToHelmArgs(args);
    expect(args).toContain('--set-string');
    expect(args).toContain('licensing.licenseKey=my-secret-license');
  });
});

describe('KgatewayManager.resolveVersionAndRegistry', () => {
  test('falls back to built-in defaults when no profile is given', () => {
    const resolved = KgatewayManager.resolveVersionAndRegistry(null);
    expect(resolved.version).toBe('2.4.0');
    expect(resolved.ociRegistry).toBe(
      'oci://us-docker.pkg.dev/solo-public/enterprise-kgateway/charts',
    );
    expect(resolved.chartName).toBe('enterprise-kgateway');
    expect(resolved.gatewayApiVersion).toBe('v1.6.1');
    expect(resolved.releaseName).toBe('enterprise-kgateway');
    expect(resolved.crdsReleaseName).toBe('enterprise-kgateway-crds');
  });

  test('profile values override the built-in defaults', () => {
    const profile = {
      kgateway: { version: '2.4.0', ociRegistry: 'oci://custom/registry', chart: 'custom-chart' },
      gatewayApi: { version: 'v1.7.0', channel: 'experimental' },
    };
    const resolved = KgatewayManager.resolveVersionAndRegistry(profile);
    expect(resolved.version).toBe('2.4.0');
    expect(resolved.ociRegistry).toBe('oci://custom/registry');
    expect(resolved.chartName).toBe('custom-chart');
    expect(resolved.gatewayApiVersion).toBe('v1.7.0');
    expect(resolved.gatewayApiChannel).toBe('experimental');
  });

  test('kgatewayCrds version defaults to the same version as kgateway unless overridden', () => {
    const resolved = KgatewayManager.resolveVersionAndRegistry({ kgateway: { version: '2.4.0' } });
    expect(resolved.crdsVersion).toBe('2.4.0');
  });
});
