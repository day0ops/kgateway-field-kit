import { Feature } from '../../src/lib/feature.js';

const DEFAULT_TARGET_ROUTE = 'portal-api-public';
const DEFAULT_REQUESTS_PER_UNIT = 5;
const DEFAULT_UNIT = 'MINUTE';
// Must match portal-api-key-auth's AuthConfig config name exactly (features/portal-api-key-auth/index.js's
// buildAuthConfig()) - this is how ExtAuth's dynamic metadata for a subscription's rate limit override
// (set via the Portal frontend's "Edit Rate Limit" button) actually reaches the rate limiter.
const AUTH_CONFIG_NAME = 'portalApiKeyAuth';

/**
 * Rate-limits the API-key-gated skygate-flights route, with per-subscription overrides the
 * Portal frontend's "Edit Rate Limit" button can set (no further wiring needed for that once
 * this dynamicMetadata path exists - see docs.solo.io/kgateway/2.4.x/portal/frontend-setup/ratelimit).
 */
export class PortalRateLimitFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.targetRouteName = config.targetRouteName || DEFAULT_TARGET_ROUTE;
    this.requestsPerUnit = config.requestsPerUnit || DEFAULT_REQUESTS_PER_UNIT;
    this.unit = config.unit || DEFAULT_UNIT;
  }

  buildRateLimitConfig() {
    return {
      apiVersion: 'ratelimit.solo.io/v1alpha1',
      kind: 'RateLimitConfig',
      metadata: { name: 'portal-rate-limit', namespace: this.namespace },
      spec: {
        raw: {
          setDescriptors: [
            {
              simpleDescriptors: [{ key: 'generic_key', value: 'counter' }],
              rateLimit: { requestsPerUnit: this.requestsPerUnit, unit: this.unit },
            },
          ],
          rateLimits: [
            {
              setActions: [{ genericKey: { descriptorValue: 'counter' } }],
              limit: {
                dynamicMetadata: {
                  metadataKey: {
                    key: 'envoy.filters.http.ext_authz',
                    path: [{ key: AUTH_CONFIG_NAME }, { key: 'rateLimit' }],
                  },
                },
              },
            },
          ],
        },
      },
    };
  }

  buildTrafficPolicy() {
    return {
      apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
      kind: 'EnterpriseKgatewayTrafficPolicy',
      metadata: { name: 'portal-rate-limit', namespace: this.namespace },
      spec: {
        targetRefs: [
          { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: this.targetRouteName },
        ],
        entRateLimit: { global: { rateLimitConfigRefs: [{ name: 'portal-rate-limit' }] } },
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildRateLimitConfig());
    await this.applyResource(this.buildTrafficPolicy());
  }

  async cleanup() {
    await this.deleteResource('EnterpriseKgatewayTrafficPolicy', 'portal-rate-limit');
    await this.deleteResource('RateLimitConfig', 'portal-rate-limit');
  }
}
