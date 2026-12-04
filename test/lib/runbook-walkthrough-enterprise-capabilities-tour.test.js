import { test, expect, describe, beforeEach, afterEach, beforeAll } from 'bun:test';
import yaml from 'js-yaml';
import { FeatureManager } from '../../src/lib/feature.js';
import { KubernetesHelper } from '../../src/lib/common.js';
import { WalkthroughManager } from '../../src/lib/walkthroughs.js';
import { WalkthroughAdapter } from '../../src/lib/runbook-adapters/walkthrough.js';
import { RunbookBuilder } from '../../src/lib/runbook.js';
import { join } from 'path';
import { RoutingBasicFeature } from '../../features/routing-basic/index.js';
import { WorkshopBackendFeature } from '../../features/workshop-backend/index.js';
import { RoutingTlsSniFeature } from '../../features/routing-tls-sni/index.js';
import { AuthJwtLocalFeature } from '../../features/auth-jwt-local/index.js';
import { StaticManifestsFeature } from '../../features/static-manifests/index.js';
import { RoutingMtlsSingleTenantFeature } from '../../features/routing-mtls-single-tenant/index.js';
import { RoutingMtlsMultiTenantFeature } from '../../features/routing-mtls-multi-tenant/index.js';
import { assertResourcesSelfConsistent } from './static-manifests-consistency.js';
import { validateAgainstCrd } from './crd-schema.js';

const SCREEN_TITLES_IN_ORDER = [
  'Deploy and Route to Backend',
  'TLS Termination',
  'SNI Matching',
  'JWT Validation',
  'Observability',
  'mTLS Termination',
  'Multi-Tenant mTLS',
  'Buffering',
  'Timeouts and Retries',
  'Global Policy Attachment',
  'BackendConfigPolicy',
  'Rate Limiting',
  'WAF',
];

/** Loads the real walkthrough document this file under test actually ships. */
async function loadTourWalkthrough() {
  const walkthroughs = await WalkthroughManager.list();
  const match = walkthroughs.find(w => w.name === 'enterprise-capabilities-tour');
  if (!match) throw new Error("Walkthrough 'enterprise-capabilities-tour' not found");
  return WalkthroughManager.load(match.file);
}

/** Parses a dry-run doc list into k8s resource objects, dropping any non-object entry (e.g. a labelPatches dry-run line, which is a bash command string, not YAML). */
function resourcesFromDocs(docs) {
  return (docs || [])
    .map(doc => {
      try {
        return yaml.load(doc);
      } catch {
        return null;
      }
    })
    .filter(r => r && typeof r === 'object' && r.kind && r.metadata?.name);
}

/** Fails on any private key, in PEM, base64-encoded PEM, JWK (`"d"`), or a populated `privateKey:` Secret field. */
function expectNoPrivateKeyMaterial(text) {
  expect(text).not.toContain('PRIVATE KEY');
  // `-----BEGIN` base64-encoded, as it appears in a Secret's `data` map.
  expect(text).not.toContain('LS0tLS1CRUdJTi');
  expect(text).not.toMatch(/"d":"/);
  expect(text).not.toMatch(/privateKey:[ \t]*\S/);
}

let originalFeatures, originalGatewayRef, originalKubectl;

beforeEach(() => {
  originalFeatures = FeatureManager.features;
  originalGatewayRef = FeatureManager.gatewayRef;
  FeatureManager.features = new Map();
  FeatureManager.gatewayRef = null;
  FeatureManager.register('routing-basic', RoutingBasicFeature);
  FeatureManager.register('workshop-backend', WorkshopBackendFeature);
  FeatureManager.register('routing-tls-sni', RoutingTlsSniFeature);
  FeatureManager.register('auth-jwt-local', AuthJwtLocalFeature);
  FeatureManager.register('static-manifests', StaticManifestsFeature);
  FeatureManager.register('routing-mtls-single-tenant', RoutingMtlsSingleTenantFeature);
  FeatureManager.register('routing-mtls-multi-tenant', RoutingMtlsMultiTenantFeature);

  originalKubectl = KubernetesHelper.kubectl;
  // auth-jwt-local's deploy() always reads its signing-key Secret first, live or not - fake
  // "not found" so it generates a fresh in-memory keypair instead of touching a real cluster.
  KubernetesHelper.kubectl = async args => {
    if (args[0] === 'get') return { stdout: '', exitCode: 1 };
    return { stdout: '', exitCode: 0 };
  };
});

afterEach(() => {
  FeatureManager.features = originalFeatures;
  FeatureManager.gatewayRef = originalGatewayRef;
  KubernetesHelper.kubectl = originalKubectl;
});

describe('enterprise-capabilities-tour walkthrough document', () => {
  test('is discoverable and resolves to 13 screens plus the workshop-backend preProvision', async () => {
    const walkthrough = await loadTourWalkthrough();
    expect(walkthrough.screens).toHaveLength(13);
    expect(walkthrough.preProvision.map(f => f.name)).toEqual(['workshop-backend']);
  });

  test('WalkthroughAdapter.generate renders all 13 screen headings in order, with no template or credential leaks', async () => {
    const md = await WalkthroughAdapter.generate('enterprise-capabilities-tour', 1, process.cwd());

    let lastIndex = -1;
    for (const title of SCREEN_TITLES_IN_ORDER) {
      const idx = md.indexOf(title);
      expect(idx).toBeGreaterThan(lastIndex);
      lastIndex = idx;
    }

    // Fixed literal hostnames only - this walkthrough has no `environment:` field, so nothing
    // should ever resolve (or fail to resolve) a {{env.*}} template.
    expect(md).not.toMatch(/\{\{\s*env\./);
    expectNoPrivateKeyMaterial(md);
    // The namespace-default fix for auth-jwt-local's sidecar - a leaked "undefined" would mean
    // this screen's config forgot to resolve a namespace.
    expect(md).not.toContain('undefined');
  });

  test('every markdown heading in the rendered body is a screen heading at the requested level - no sidecar sibling headings', async () => {
    const md = await WalkthroughAdapter.generate(
      'enterprise-capabilities-tour',
      1,
      process.cwd(),
      3,
    );
    const headings = md.replace(/```[\s\S]*?```/g, '').match(/^#+ .*$/gm);
    expect(headings).toEqual(SCREEN_TITLES_IN_ORDER.map(title => `### ${title}`));
  });

  test('renders exactly one definition of each Gateway, so no later block re-points a Gateway at another shape or issuer', async () => {
    const md = await WalkthroughAdapter.generate('enterprise-capabilities-tour', 1, process.cwd());
    const gateways = [...md.matchAll(/```yaml\n([\s\S]*?)\n```/g)]
      .map(m => yaml.load(m[1]))
      .filter(r => r?.kind === 'Gateway');
    const names = gateways.map(g => g.metadata.name);
    expect(names).toContain('workshop-backend-gateway');
    expect(new Set(names).size).toBe(names.length);
    for (const gateway of gateways) {
      expect(gateway.metadata.annotations['cert-manager.io/cluster-issuer']).toBe(
        'selfsigned-issuer',
      );
    }
  });

  test("no screen's dry-run preview (the live TUI's Applied Configuration panel) carries private key material", async () => {
    const walkthrough = await loadTourWalkthrough();
    for (const ref of [
      ...walkthrough.preProvision,
      ...walkthrough.screens.flatMap(s => s.setup || []),
    ]) {
      const docs = await FeatureManager.deploy(ref.name, ref.config || {}, { dryRun: true });
      expectNoPrivateKeyMaterial((docs || []).join('\n'));
    }
  });

  test('every rendered curl command against an https:// URL carries -k (every dedicated Gateway in this tour serves a self-signed cert)', async () => {
    const md = await WalkthroughAdapter.generate('enterprise-capabilities-tour', 1, process.cwd());

    const curlBlocks = [...md.matchAll(/```bash\n([\s\S]*?)\n```/g)].map(m => m[1]);
    const httpsBlocks = curlBlocks.filter(block => block.includes('https://'));
    expect(httpsBlocks.length).toBeGreaterThan(0);
    for (const block of httpsBlocks) {
      expect(block).toContain('-k');
    }

    // Lab 6's observability checks hit the Envoy admin/control-plane metrics ports directly
    // over plain HTTP (via port-forward, not through the TLS Gateway) - no -k applies there.
    const httpOnlyBlocks = curlBlocks.filter(
      block => block.includes('http://') && !block.includes('https://'),
    );
    expect(httpOnlyBlocks.length).toBe(2);
    for (const block of httpOnlyBlocks) {
      expect(block).not.toContain('-k');
    }
  });
});

describe('JWT validation token', () => {
  test("the live credential mints exactly what auth-jwt-local's policy accepts", async () => {
    const walkthrough = await loadTourWalkthrough();
    const screen = walkthrough.screens.find(s => s.name === 'jwt-validation');
    const step = screen.steps.find(s => s.expectStatus === 200);
    const instanceName = screen.setup[0].config.instanceName || 'auth-jwt-local';
    expect(walkthrough.credentials[step.credential]).toEqual({
      type: 'local-jwt',
      secretName: AuthJwtLocalFeature.secretNameFor(instanceName),
      issuer: AuthJwtLocalFeature.ISSUER,
      keyId: AuthJwtLocalFeature.KEY_ID,
    });
  });

  test('the document mints $TOKEN before the step that sends it', async () => {
    const md = await WalkthroughAdapter.generate('enterprise-capabilities-tour', 1, process.cwd());
    const minted = md.indexOf('export TOKEN=');
    expect(minted).toBeGreaterThan(-1);
    expect(md.indexOf('-H "Authorization: Bearer ${TOKEN}"')).toBeGreaterThan(minted);
    expect(md).not.toContain('<token>');
  });
});

describe('full runbook built from the tour profile', () => {
  test('nests every screen once under a single Lab heading, then removes what the tour left applied in Cleanup', async () => {
    const md = await new RunbookBuilder({
      title: 'Tour',
      profile: {
        name: 'enterprise-capabilities-tour',
        file: join(process.cwd(), 'config/profiles/enterprise-capabilities-tour.yaml'),
      },
      addons: [],
      usecases: [],
      walkthroughs: ['enterprise-capabilities-tour'],
      projectRoot: process.cwd(),
    }).build();

    const lab = md.slice(
      md.indexOf('## Lab 1: Enterprise Capabilities Tour'),
      md.indexOf('## Cleanup'),
    );
    const headings = lab.replace(/```[\s\S]*?```/g, '').match(/^#+ .*$/gm);
    expect(headings).toEqual([
      '## Lab 1: Enterprise Capabilities Tour',
      '### Walkthrough',
      ...SCREEN_TITLES_IN_ORDER.map(t => `#### ${t}`),
    ]);

    const cleanup = md.slice(md.indexOf('## Cleanup'));
    expect(cleanup).toContain('### Lab 1: Enterprise Capabilities Tour');
    expect(cleanup).toContain(
      'kubectl delete Gateway workshop-backend-gateway -n kgateway-system --ignore-not-found=true',
    );
    expectNoPrivateKeyMaterial(md);

    // Each block is separated by exactly one blank line, and every teardown has a single lead.
    expect(lab).not.toMatch(/\n\n\n/);
    expect(lab).not.toMatch(/applied:\n\n[^`]/);
    expect(lab).toContain('counting responses by HTTP status.');
  });
});

describe('policy resources', () => {
  test('every policy resource the tour applies is valid against the pinned 2.4.0 CRD schemas', async () => {
    const walkthrough = await loadTourWalkthrough();
    const resources = walkthrough.screens
      .flatMap(s => s.setup || [])
      .filter(ref => ref.name === 'static-manifests')
      .flatMap(ref => ref.config.resources || [])
      // RateLimitConfig's CRD preserves unknown fields, so there is no schema to check it against.
      .filter(r => r.kind !== 'RateLimitConfig');
    expect(resources.length).toBeGreaterThanOrEqual(7);
    for (const resource of resources) {
      expect({ name: resource.metadata.name, errors: validateAgainstCrd(resource) }).toEqual({
        name: resource.metadata.name,
        errors: [],
      });
    }
  });

  test('the WAF blocks exactly the steps expecting 403: each attack payload matches a rule, the ordinary request matches none', async () => {
    const screen = (await loadTourWalkthrough()).screens.find(s => s.name === 'waf');
    const wafPolicy = screen.setup[0].config.resources.find(r => r.kind === 'WAFPolicy');
    const rules = wafPolicy.spec.customDirectives.map(d => {
      const [, pattern] = d.inline.match(/^SecRule QUERY_STRING "@rx (.*)" "/);
      // ModSecurity's inline (?i:...) group, as a JS case-insensitive regex.
      return new RegExp(pattern.replace(/^\(\?i:/, '(?:'), 'i');
    });
    expect(rules).toHaveLength(2);
    for (const step of screen.steps) {
      const query = new URL(step.url).search.slice(1);
      const blocked = rules.some(rule => rule.test(query));
      expect({ label: step.label, blocked }).toEqual({
        label: step.label,
        blocked: step.expectStatus === 403,
      });
    }
    expect(screen.steps.map(s => s.expectStatus).sort()).toEqual([200, 403, 403]);
  });
});

describe('policy checks that can fail', () => {
  const seconds = duration => Number(duration.replace(/s$/, ''));
  const delayOf = step =>
    step.url && Number(new URL(step.url).pathname.match(/^\/delay\/(\d+)$/)?.[1]);
  const screenNamed = async name =>
    (await loadTourWalkthrough()).screens.find(s => s.name === name);
  const policyOf = screen => screen.setup[0].config.resources[0].spec;

  test('timeouts-retries: a delay past the per-try timeout expects 504, one inside it 200, and the backend logs prove a retry', async () => {
    const screen = await screenNamed('timeouts-retries');
    const { retry, timeouts } = policyOf(screen);
    const delayed = screen.steps.filter(s => delayOf(s));
    expect(delayed.map(s => [delayOf(s) < seconds(retry.perTryTimeout), s.expectStatus])).toEqual([
      [true, 200],
      [false, 504],
    ]);
    // Default route timeout is 15s, so without the policy the slow request would still return 200.
    expect(seconds(timeouts.request)).toBeLessThan(15);

    const forced = screen.steps.find(s => s.url?.endsWith('/status/503'));
    expect(retry.retryOn).toContain('5xx');
    const logs = screen.steps.find(s => s.kind === 'logs');
    expect(screen.steps.indexOf(logs)).toBe(screen.steps.indexOf(forced) + 1);
    expect(logs).toMatchObject({ deployment: 'workshop-backend', match: '/status/503' });
    expect(logs.expectMinMatches).toBeGreaterThan(1);
  });

  test('global-policy-attachment: only the label-selected policy can cut off the slow request', async () => {
    const walkthrough = await loadTourWalkthrough();
    const screen = walkthrough.screens.find(s => s.name === 'global-policy-attachment');
    const timeout = seconds(policyOf(screen).timeouts.request);
    const slow = screen.steps.find(s => s.expectStatus === 504);
    expect(delayOf(slow)).toBeGreaterThan(timeout);
    expect(screen.steps.find(s => s.expectStatus === 200 && delayOf(s) < timeout)).toBeDefined();
    // The previous screen's name-targeted timeout policy comes off first.
    expect(screen.teardown.map(r => r.config.instanceName)).toEqual(['timeouts-retries']);
  });

  test('backend-config-policy: a response over maxHeadersCount expects 502, one under it 200', async () => {
    const screen = await screenNamed('backend-config-policy');
    const max = policyOf(screen).commonHttpProtocolOptions.maxHeadersCount;
    // go-httpbin adds its own handful of headers on top of one per query parameter.
    const BASELINE_HEADERS = 6;
    const headerCount = step =>
      [...new URL(step.url).searchParams.keys()].length + BASELINE_HEADERS;
    expect(screen.steps.map(s => [headerCount(s) > max, s.expectStatus])).toEqual([
      [false, 200],
      [true, 502],
    ]);
    expect(max).toBeLessThan(100);
  });

  test("buffering's oversized POST really exceeds the policy's maxRequestSize", async () => {
    const screen = (await loadTourWalkthrough()).screens.find(s => s.name === 'buffering');
    const limit = screen.setup[0].config.resources[0].spec.buffer.maxRequestSize;
    const units = { Ki: 1024, Mi: 1024 ** 2 };
    const [, amount, unit] = limit.match(/^(\d+)(Ki|Mi)?$/);
    const limitBytes = Number(amount) * (units[unit] ?? 1);
    const step = screen.steps.find(s => s.expectStatus === 413);
    expect(step.bodyBytes).toBeGreaterThan(limitBytes);
  });
});

describe('example hostnames', () => {
  test('every hostname the tour serves or requests is under an RFC 2606 reserved TLD, so a DNS fallback can never reach a registrable domain', async () => {
    const walkthrough = await loadTourWalkthrough();
    const hostnames = new Set();
    JSON.stringify(walkthrough, (key, value) => {
      if (['hostname', 'hostnames'].includes(key)) [value].flat().forEach(h => hostnames.add(h));
      if (key === 'url' && value.startsWith('https://')) hostnames.add(new URL(value).hostname);
      return value;
    });
    const named = [...hostnames].filter(h => !/^\d+\.\d+\.\d+\.\d+$/.test(h));
    expect(named).toHaveLength(9);
    for (const host of named) expect(host).toMatch(/\.(test|example|invalid)$/);
  });
});

describe('step address overrides', () => {
  test('no step relies on a hand-filled address placeholder; every Gateway-bound step resolves its Gateway live', async () => {
    const walkthrough = await loadTourWalkthrough();
    const steps = walkthrough.screens.flatMap(s => s.steps);
    expect(JSON.stringify(walkthrough)).not.toContain('<LB-IP>');
    for (const step of steps.filter(s => s.url)) {
      expect({ url: step.url, placeholder: /[<>]/.test(step.url) }).toEqual({
        url: step.url,
        placeholder: false,
      });
      expect(() => new URL(step.url)).not.toThrow();
    }
    // Plain-http steps only ever reach an in-cluster port through the forward they declare.
    for (const step of steps.filter(s => s.url?.startsWith('http://'))) {
      expect(new URL(step.url).port).toBe(String(step.portForward.port));
    }
    for (const step of steps.filter(s => s.url?.startsWith('https://'))) {
      expect({ label: step.label, resolveGateway: !!step.resolveGateway }).toEqual({
        label: step.label,
        resolveGateway: true,
      });
    }
  });

  test("each step's resolveGateway and clientCertSecret name a Gateway and a client cert Secret that are live when that screen runs", async () => {
    const walkthrough = await loadTourWalkthrough();
    const instanceKey = ref => `${ref.name}:${(ref.config || {}).instanceName ?? ''}`;
    const liveNamesOf = async ref =>
      resourcesFromDocs(
        await FeatureManager.deploy(ref.name, ref.config || {}, { dryRun: true }),
      ).flatMap(r => {
        if (r.kind === 'Gateway') return [`Gateway/${r.metadata.name}`];
        if (r.kind === 'Certificate' && !r.spec.isCA) return [`Secret/${r.spec.secretName}`];
        return [];
      });

    const live = new Map();
    const checked = [];
    for (const ref of walkthrough.preProvision) live.set(instanceKey(ref), await liveNamesOf(ref));
    for (const screen of walkthrough.screens) {
      for (const ref of screen.teardown || []) live.delete(instanceKey(ref));
      for (const ref of screen.setup || []) live.set(instanceKey(ref), await liveNamesOf(ref));
      const liveNames = new Set([...live.values()].flat());
      for (const step of screen.steps) {
        const needed = [
          step.resolveGateway && `Gateway/${step.resolveGateway.name}`,
          step.clientCertSecret && `Secret/${step.clientCertSecret.name}`,
        ].filter(Boolean);
        for (const name of needed) {
          checked.push(name);
          expect({ screen: screen.name, name, live: liveNames.has(name) }).toEqual({
            screen: screen.name,
            name,
            live: true,
          });
        }
      }
    }
    expect(checked.filter(name => name.startsWith('Secret/'))).toHaveLength(3);
  });
});

describe('Gateway-ref-per-screen', () => {
  test("only workshop-backend owns the shared Gateway ref - no later screen moves it, and each screen's routes name their own Gateway explicitly", async () => {
    const walkthrough = await loadTourWalkthrough();

    for (const ref of walkthrough.preProvision) {
      await FeatureManager.deploy(ref.name, ref.config || {}, { dryRun: true });
    }
    expect(FeatureManager.getGatewayRef().name).toBe('workshop-backend-gateway');

    const gatewayRefByScreen = {};
    const docsByScreen = {};
    for (const screen of walkthrough.screens) {
      for (const ref of screen.teardown || []) {
        await FeatureManager.cleanup(ref.name, ref.config || {});
      }
      const docs = [];
      for (const ref of screen.setup || []) {
        docs.push(
          ...((await FeatureManager.deploy(ref.name, ref.config || {}, { dryRun: true })) || []),
        );
      }
      docsByScreen[screen.name] = resourcesFromDocs(docs);
      gatewayRefByScreen[screen.name] = FeatureManager.getGatewayRef().name;
    }

    for (const screen of walkthrough.screens) {
      expect({ screen: screen.name, ref: gatewayRefByScreen[screen.name] }).toEqual({
        screen: screen.name,
        ref: 'workshop-backend-gateway',
      });
    }

    // The live TUI re-applies earlier screens when jumping back (ensureAppliedThrough), after
    // every later screen has already run - routing-basic must still land on the tour's Gateway.
    const baselineSetup = walkthrough.screens.find(s => s.name === 'baseline-route').setup[0];
    const reapplied = resourcesFromDocs(
      await FeatureManager.deploy(baselineSetup.name, baselineSetup.config, { dryRun: true }),
    );
    expect(reapplied.find(r => r.kind === 'HTTPRoute').spec.parentRefs[0].name).toBe(
      'workshop-backend-gateway',
    );

    const baselineRoute = docsByScreen['baseline-route'].find(r => r.kind === 'HTTPRoute');
    expect(baselineRoute.spec.parentRefs[0].name).toBe('workshop-backend-gateway');

    const tlsRoute = docsByScreen['tls-termination'].find(r => r.kind === 'HTTPRoute');
    expect(tlsRoute.spec.parentRefs[0].name).toBe('tls-termination-gateway');

    const sniRoutes = docsByScreen['sni-matching'].filter(r => r.kind === 'HTTPRoute');
    expect(sniRoutes).toHaveLength(3);
    for (const route of sniRoutes)
      expect(route.spec.parentRefs[0].name).toBe('sni-matching-gateway');

    const mtlsRoute = docsByScreen['mtls-termination'].find(r => r.kind === 'HTTPRoute');
    expect(mtlsRoute.spec.parentRefs[0].name).toBe('mtls-termination-gateway');

    const multiTenantRoutes = docsByScreen['multi-tenant-mtls'].filter(r => r.kind === 'HTTPRoute');
    expect(multiTenantRoutes).toHaveLength(3);
    for (const route of multiTenantRoutes)
      expect(route.spec.parentRefs[0].name).toBe('multi-tenant-mtls-gateway');
    const multiTenantPolicies = docsByScreen['multi-tenant-mtls'].filter(
      r => r.kind === 'ListenerPolicy',
    );
    expect(multiTenantPolicies).toHaveLength(3);
    for (const policy of multiTenantPolicies) {
      expect(policy.spec.targetRefs[0].name).toBe('multi-tenant-mtls-gateway');
    }

    // routing-basic's own HTTPRoute is only ever (re-)rendered once, in screen 1 - it never
    // silently re-parents to whatever Gateway happens to be ambient by the time a later screen runs.
    const routingBasicScreens = walkthrough.screens.filter(s =>
      (s.setup || []).some(r => r.name === 'routing-basic'),
    );
    expect(routingBasicScreens.map(s => s.name)).toEqual(['baseline-route']);
  });
});

describe('cleanup ordering across the whole tour', () => {
  /** Resource keys a dry-run doc set actually represents, including a Certificate's implied Secret. */
  function keysFromDocs(docs) {
    const keys = new Set();
    for (const r of resourcesFromDocs(docs)) {
      keys.add(`${r.kind.toLowerCase()}/${r.metadata.name}`);
      // cert-manager's own controller creates a Certificate's spec.secretName Secret as a live
      // side effect - no feature ever renders it directly via applyResource, but cleanup()
      // correctly deletes it, so the model must account for it too.
      if (r.kind === 'Certificate' && r.spec?.secretName) keys.add(`secret/${r.spec.secretName}`);
      // Likewise cert-manager's gateway-shim issues a Certificate (named after its Secret) per
      // listener certificateRef of a cert-manager-annotated Gateway.
      if (r.kind === 'Gateway' && r.metadata.annotations?.['cert-manager.io/cluster-issuer']) {
        for (const ref of r.spec.listeners.flatMap(l => l.tls?.certificateRefs || [])) {
          keys.add(`certificate/${ref.name}`);
          keys.add(`secret/${ref.name}`);
        }
      }
    }
    return keys;
  }

  /** Identifies a feature instance by registered name + instanceName, so a teardown ref can be matched back to the setup ref that actually created it - independent of whatever fields the teardown's own config happens to declare. */
  function instanceKey(ref) {
    return `${ref.name}:${(ref.config || {}).instanceName ?? ''}`;
  }

  /** Everything a setup ref creates live: its dry-run docs plus side effects a dry run never renders. */
  async function createdKeys(ref) {
    const keys = keysFromDocs(
      await FeatureManager.deploy(ref.name, ref.config || {}, { dryRun: true }),
    );
    // auth-jwt-local's first live deploy generates its signing-key Secret; a dry run never renders it.
    if (ref.name === 'auth-jwt-local') {
      keys.add(`secret/${AuthJwtLocalFeature.secretNameFor(ref.config?.instanceName || ref.name)}`);
    }
    return keys;
  }

  test('every teardown deletes exactly what its own matching setup created - no more, no less, and nothing already gone', async () => {
    const walkthrough = await loadTourWalkthrough();
    const live = new Set();
    const createdByInstance = new Map();
    let calls = [];
    KubernetesHelper.kubectl = async args => {
      calls.push(args);
      if (args[0] === 'get') return { stdout: '', exitCode: 1 };
      return { stdout: '', exitCode: 0 };
    };

    for (const ref of walkthrough.preProvision) {
      const keys = await createdKeys(ref);
      for (const key of keys) live.add(key);
      createdByInstance.set(instanceKey(ref), keys);
    }

    for (const screen of walkthrough.screens) {
      for (const ref of screen.teardown || []) {
        calls = [];
        // force: true - matches WalkthroughEngine's own mid-walkthrough teardown, which must
        // always fully remove what it tears down (unlike the interactive `clean` CLI default).
        await FeatureManager.cleanup(ref.name, { ...(ref.config || {}), force: true });
        const deletedKeys = calls
          .filter(c => c[0] === 'delete')
          .map(c => `${c[1].toLowerCase()}/${c[2]}`);

        const expectedKeys = createdByInstance.get(instanceKey(ref));
        expect(expectedKeys).toBeDefined();
        expect(deletedKeys.slice().sort()).toEqual([...expectedKeys].sort());

        for (const key of deletedKeys) {
          expect(live.has(key)).toBe(true);
          live.delete(key);
        }
      }
      for (const ref of screen.setup || []) {
        const keys = await createdKeys(ref);
        for (const key of keys) live.add(key);
        createdByInstance.set(instanceKey(ref), keys);
      }
    }
  });

  test('a reader following the rendered document (teardowns, then the final Cleanup) deletes every resource the tour creates, exactly once', async () => {
    const walkthrough = await loadTourWalkthrough();
    const created = new Set();
    for (const ref of [
      ...walkthrough.preProvision,
      ...walkthrough.screens.flatMap(s => s.setup || []),
    ]) {
      for (const key of await createdKeys(ref)) created.add(key);
    }

    const doc = [
      await WalkthroughAdapter.generate('enterprise-capabilities-tour', 1, process.cwd()),
      await WalkthroughAdapter.cleanup('enterprise-capabilities-tour', process.cwd()),
    ].join('\n');
    const deleted = [...doc.matchAll(/^kubectl delete (\S+) (\S+)/gm)].map(
      ([, kind, name]) => `${kind.toLowerCase()}/${name}`,
    );

    expect(deleted.filter((key, i) => deleted.indexOf(key) !== i)).toEqual([]);
    expect(deleted.slice().sort()).toEqual([...created].sort());
    // The label global-policy-attachment added to routing-basic comes off with its policy.
    expect(doc).toContain('kubectl label HTTPRoute routing-basic -n kgateway-system app-');
  });

  test('teardowns name the screen that applied what they remove, never a generic feature name', async () => {
    const md = await WalkthroughAdapter.generate('enterprise-capabilities-tour', 1, process.cwd());
    const leads = md.match(/^First remove .*$/gm);
    const walkthrough = await loadTourWalkthrough();
    expect(leads).toHaveLength(walkthrough.screens.flatMap(s => s.teardown || []).length);
    for (const lead of leads) expect(lead).toMatch(/^First remove what \*.+\* applied:$/);
    // mtls-termination tears down sni-matching's Gateway, three screens back.
    const mtls = md.slice(md.indexOf('## mTLS Termination'), md.indexOf('## Multi-Tenant mTLS'));
    expect(mtls).toContain('First remove what *SNI Matching* applied:');
  });

  test("global-policy-attachment's labelPatches teardown removes exactly the label key its own setup added", async () => {
    const walkthrough = await loadTourWalkthrough();
    const gpaScreen = walkthrough.screens.find(s => s.name === 'global-policy-attachment');
    const bcpScreen = walkthrough.screens.find(s => s.name === 'backend-config-policy');

    const setupPatch = gpaScreen.setup.find(r => r.name === 'static-manifests').config
      .labelPatches[0];
    const teardownRef = bcpScreen.teardown.find(r => r.name === 'static-manifests');
    const teardownPatch = teardownRef.config.labelPatches[0];

    expect(teardownPatch.resource).toBe(setupPatch.resource);
    expect(teardownPatch.name).toBe(setupPatch.name);
    expect(Object.keys(teardownPatch.labels)).toEqual(Object.keys(setupPatch.labels));

    const calls = [];
    KubernetesHelper.kubectl = async args => {
      calls.push(args);
      return { stdout: '', exitCode: 0 };
    };
    await FeatureManager.cleanup('static-manifests', teardownRef.config);

    const labelCall = calls.find(c => c[0] === 'label');
    expect(labelCall).toEqual([
      'label',
      'HTTPRoute',
      'routing-basic',
      '-n',
      FeatureManager.getDefaultNamespace(),
      'app-',
    ]);
  });
});

describe('static-manifests self-consistency per screen', () => {
  let walkthrough;
  beforeAll(async () => {
    walkthrough = await loadTourWalkthrough();
  });

  function resourcesFor(screenName) {
    const screen = walkthrough.screens.find(s => s.name === screenName);
    return screen.setup.find(r => r.name === 'static-manifests').config.resources;
  }

  const EXTERNAL_ROUTING_BASIC = {
    external: true,
    kind: 'HTTPRoute',
    name: 'routing-basic',
    reason: "created by the baseline-route screen's routing-basic feature, not this screen",
  };
  const EXTERNAL_WORKSHOP_BACKEND_SERVICE = {
    external: true,
    kind: 'Service',
    name: 'workshop-backend',
    reason: 'created by the workshop-backend preProvision feature, not this screen',
  };
  const EXTERNAL_ROUTING_BASIC_LABEL = {
    external: true,
    kind: 'HTTPRoute',
    matchLabels: { app: 'workshop-backend' },
    reason: "routing-basic, labeled by this screen's own labelPatches",
  };

  test('buffering', () => {
    expect(() =>
      assertResourcesSelfConsistent([...resourcesFor('buffering'), EXTERNAL_ROUTING_BASIC]),
    ).not.toThrow();
  });

  test('timeouts-retries', () => {
    expect(() =>
      assertResourcesSelfConsistent([...resourcesFor('timeouts-retries'), EXTERNAL_ROUTING_BASIC]),
    ).not.toThrow();
  });

  test('global-policy-attachment (targetSelectors, matched via its own labelPatches)', () => {
    expect(() =>
      assertResourcesSelfConsistent([
        ...resourcesFor('global-policy-attachment'),
        EXTERNAL_ROUTING_BASIC_LABEL,
      ]),
    ).not.toThrow();
  });

  test('backend-config-policy', () => {
    expect(() =>
      assertResourcesSelfConsistent([
        ...resourcesFor('backend-config-policy'),
        EXTERNAL_WORKSHOP_BACKEND_SERVICE,
      ]),
    ).not.toThrow();
  });

  test('rate-limiting', () => {
    expect(() =>
      assertResourcesSelfConsistent([...resourcesFor('rate-limiting'), EXTERNAL_ROUTING_BASIC]),
    ).not.toThrow();
  });

  test('waf', () => {
    expect(() =>
      assertResourcesSelfConsistent([...resourcesFor('waf'), EXTERNAL_ROUTING_BASIC]),
    ).not.toThrow();
  });

  test('without the external exemption, the same config correctly fails self-consistency (the check has teeth)', () => {
    expect(() => assertResourcesSelfConsistent(resourcesFor('buffering'))).toThrow(/routing-basic/);
  });
});
