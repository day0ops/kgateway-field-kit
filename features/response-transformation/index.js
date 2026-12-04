import { Feature } from '../../src/lib/feature.js';

const DEFAULT_HEADER_NAME = 'X-Transformed-By';
const DEFAULT_HEADER_VALUE = 'kgateway';

/**
 * Demonstrates kgateway's response transformation - adding a header and reshaping the JSON
 * body - entirely at the gateway, with no change to skygate itself. Targets `/v1/meta`
 * ({"version": "...", "color": "..."}) via its own walkthrough step: a small, fixed-shape
 * object is simple to re-template with a new field, unlike the `/v1/flights` array every
 * other screen hits.
 */
export class ResponseTransformationFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.targetRouteName = config.targetRouteName;
    this.headerName = config.headerName || DEFAULT_HEADER_NAME;
    this.headerValue = config.headerValue || DEFAULT_HEADER_VALUE;
  }

  /** @throws {Error} if config.targetRouteName is missing */
  validate() {
    if (!this.targetRouteName) {
      throw new Error('response-transformation requires config.targetRouteName');
    }
    return true;
  }

  buildTrafficPolicy() {
    return {
      apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
      kind: 'EnterpriseKgatewayTrafficPolicy',
      metadata: { name: this.name, namespace: this.namespace },
      spec: {
        targetRefs: [
          { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: this.targetRouteName },
        ],
        transformation: {
          response: {
            add: [{ name: this.headerName, value: this.headerValue }],
            body: {
              parseAs: 'AsJson',
              value:
                '{"version": "{{ version }}", "color": "{{ color }}", "poweredBy": "kgateway"}',
            },
          },
        },
      },
    };
  }

  async deploy() {
    await this.applyResource(this.buildTrafficPolicy());
  }

  async cleanup() {
    await this.deleteResource('EnterpriseKgatewayTrafficPolicy', this.name);
  }
}
