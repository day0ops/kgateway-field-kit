import { test, expect, describe } from 'bun:test';
import yaml from 'js-yaml';
import { generate, cleanup } from '../../features/static-manifests/runbook.js';

describe('features/static-manifests/runbook.js', () => {
  test('generate renders each configured resource as its own yaml block, namespace-defaulted', () => {
    const md = generate({
      namespace: 'tour',
      resources: [
        {
          apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
          kind: 'EnterpriseKgatewayTrafficPolicy',
          metadata: { name: 'buffering' },
          spec: { buffer: { maxRequestSize: '1Ki' } },
        },
      ],
    });

    const yamlBlock = md.match(/```yaml\n([\s\S]*?)\n```/)[1];
    const policy = yaml.load(yamlBlock);
    expect(policy.kind).toBe('EnterpriseKgatewayTrafficPolicy');
    expect(policy.metadata).toEqual({ name: 'buffering', namespace: 'tour' });
  });

  test('generate renders a labelPatches entry as a ```bash kubectl label command, never inside a yaml fence', () => {
    const md = generate({
      namespace: 'tour',
      labelPatches: [
        { resource: 'HTTPRoute', name: 'routing-basic', labels: { app: 'workshop-backend' } },
      ],
    });

    expect(md).toContain('```bash');
    expect(md).toContain(
      'kubectl label HTTPRoute routing-basic -n tour app=workshop-backend --overwrite',
    );

    const bashBlock = md.match(/```bash\n([\s\S]*?)\n```/)[1];
    expect(bashBlock).not.toContain('kind:');
    expect(md).not.toContain('```yaml');
  });

  test('generate renders both resources and labelPatches when a screen configures both, resources first', () => {
    const md = generate({
      namespace: 'tour',
      resources: [
        {
          apiVersion: 'enterprisekgateway.solo.io/v1alpha1',
          kind: 'EnterpriseKgatewayTrafficPolicy',
          metadata: { name: 'global-policy-attachment' },
          spec: {
            targetSelectors: [{ kind: 'HTTPRoute', matchLabels: { app: 'workshop-backend' } }],
          },
        },
      ],
      labelPatches: [
        { resource: 'HTTPRoute', name: 'routing-basic', labels: { app: 'workshop-backend' } },
      ],
    });

    expect(md.indexOf('```yaml')).toBeGreaterThanOrEqual(0);
    expect(md.indexOf('```bash')).toBeGreaterThan(md.indexOf('```yaml'));
  });

  test('generate renders nothing when neither resources nor labelPatches are configured', () => {
    const md = generate({ namespace: 'tour' });
    expect(md).not.toContain('```');
  });

  test('cleanup renders the same deletes (reverse apply order) and label removals StaticManifestsFeature#cleanup() runs', () => {
    const md = cleanup({
      namespace: 'tour',
      resources: [
        { kind: 'RateLimitConfig', metadata: { name: 'rl' } },
        { kind: 'EnterpriseKgatewayTrafficPolicy', metadata: { name: 'rl' } },
      ],
      labelPatches: [
        { resource: 'HTTPRoute', name: 'routing-basic', labels: { app: 'x', tier: 'y' } },
      ],
    });
    expect(md).toBe(
      [
        '```bash',
        'kubectl delete EnterpriseKgatewayTrafficPolicy rl -n tour --ignore-not-found=true',
        'kubectl delete RateLimitConfig rl -n tour --ignore-not-found=true',
        'kubectl label HTTPRoute routing-basic -n tour app- tier-',
        '```',
      ].join('\n'),
    );
  });

  test('cleanup renders nothing when nothing is configured', () => {
    expect(cleanup({ namespace: 'tour' })).toBe('');
  });

  test('generate emits no markdown heading of its own - the enclosing screen or lab heading introduces it', () => {
    const md = generate({
      namespace: 'tour',
      resources: [{ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'x' } }],
      labelPatches: [{ resource: 'HTTPRoute', name: 'r', labels: { a: 'b' } }],
    });
    const outsideFences = md.replace(/```[\s\S]*?```/g, '');
    expect(outsideFences).not.toMatch(/^#/m);
    expect(md).not.toContain('static-manifests');
  });
});
