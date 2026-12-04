import { test, expect, describe } from 'bun:test';
import { WalkthroughManager } from '../../src/lib/walkthroughs.js';
import { WalkthroughAdapter } from '../../src/lib/runbook-adapters/walkthrough.js';
import '../../features/index.js';

describe('progressive-hardening runbook teardowns', () => {
  test('each teardown renders the delete commands for what its screen removes', async () => {
    const md = await WalkthroughAdapter.generate('progressive-hardening', 1, process.cwd(), 3);
    const authn = md.slice(md.indexOf('### AuthN via Keycloak'), md.indexOf('### AuthZ via RBAC'));
    expect(authn).toContain('First remove what *Response Transformation* applied:');
    expect(authn).toContain(
      'kubectl delete EnterpriseKgatewayTrafficPolicy response-transformation -n kgateway-system --ignore-not-found=true',
    );

    const delivery = md.slice(md.indexOf('### Progressive Delivery'));
    expect(delivery).toContain(
      'kubectl delete EnterpriseKgatewayTrafficPolicy auth-jwt-policy -n kgateway-system --ignore-not-found=true',
    );
  });

  test('its final cleanup removes the backend Gateway and its TLS cert once', async () => {
    const md = await WalkthroughAdapter.cleanup('progressive-hardening', process.cwd());
    expect(md.split('kubectl delete Gateway skygate-walkthrough-gateway ')).toHaveLength(2);
    expect(md.split('kubectl delete HTTPRoute routing-basic ')).toHaveLength(2);
    expect(md).toContain(
      'kubectl delete Secret skygate-walkthrough-gateway-tls -n kgateway-system --ignore-not-found=true',
    );
  });
});

describe('progressive-hardening walkthrough definition', () => {
  test('is discoverable via WalkthroughManager.list', async () => {
    const walkthroughs = await WalkthroughManager.list();
    const match = walkthroughs.find(w => w.name === 'progressive-hardening');
    expect(match).toBeDefined();
    expect(match.description).toContain('HTTP');
  });

  test('loads and resolves environment templates for all seven screens', async () => {
    const walkthroughs = await WalkthroughManager.list();
    const match = walkthroughs.find(w => w.name === 'progressive-hardening');
    const walkthrough = await WalkthroughManager.load(match.file);

    expect(walkthrough.screens.map(s => s.name)).toEqual([
      'plain-http',
      'tls',
      'tls-only',
      'transformation',
      'authn',
      'authz',
      'progressive-delivery',
    ]);

    const httpScreen = walkthrough.screens[0];
    expect(httpScreen.setup[0].name).toBe('routing-basic');
    expect(httpScreen.setup[0].config.hostname).toBe('demo.kgw.lab.day0ops.com');
    expect(httpScreen.setup[0].config.listenerName).toBe('http');
    expect(httpScreen.steps[0].url).toContain('http://');

    const tlsScreen = walkthrough.screens[1];
    expect(tlsScreen.setup[0].config.listenerName).toBe('https');
    expect(tlsScreen.steps[0].url).toContain('https://');
    expect(tlsScreen.steps[0].url).toContain('demo.kgw.lab.day0ops.com');

    const tlsOnlyScreen = walkthrough.screens[2];
    expect(tlsOnlyScreen.setup[0].name).toBe('gateway-https-only');
    expect(tlsOnlyScreen.setup[0].config.hostname).toBe('demo.kgw.lab.day0ops.com');
    expect(tlsOnlyScreen.steps[0].url).toContain('http://');
    expect(tlsOnlyScreen.steps[0].expectConnectionFailure).toBe(true);

    const transformationScreen = walkthrough.screens[3];
    expect(transformationScreen.setup[0].name).toBe('response-transformation');
    expect(transformationScreen.setup[0].config.targetRouteName).toBe('routing-basic');
    expect(transformationScreen.steps[0].url).toContain('/v1/meta');
    expect(transformationScreen.steps[0].expectStatus).toBe(200);
    expect(transformationScreen.steps[0].expectResponseHeader).toEqual({
      name: 'X-Transformed-By',
      value: 'kgateway',
    });

    const authnScreen = walkthrough.screens[4];
    expect(authnScreen.teardown).toEqual([{ name: 'response-transformation' }]);
    expect(authnScreen.setup[0].name).toBe('auth-jwt-policy');
    expect(authnScreen.setup[0].config.targetRouteName).toBe('routing-basic');
    expect(authnScreen.setup[0].config.keycloakBaseUrl).toBe(
      'https://keycloak.kgw.lab.day0ops.com',
    );
    expect(authnScreen.steps).toHaveLength(2);
    expect(authnScreen.steps[0].method).toBe('GET');
    expect(authnScreen.steps[0].expectStatus).toBe(401);
    expect(authnScreen.steps[1].credential).toBe('demo-viewer');
    expect(authnScreen.steps[1].expectStatus).toBe(200);

    const authzScreen = walkthrough.screens[5];
    expect(authzScreen.setup[0].name).toBe('auth-jwt-policy');
    expect(authzScreen.setup[0].config.targetRouteName).toBe('routing-basic');
    expect(authzScreen.setup[0].config.requiredRole).toBe('demo-admin');
    expect(authzScreen.steps[0].credential).toBe('demo-viewer');
    expect(authzScreen.steps[0].expectStatus).toBe(403);
    expect(authzScreen.steps[1].credential).toBe('demo-admin');
    expect(authzScreen.steps[1].expectStatus).toBe(200);

    const canaryScreen = walkthrough.screens[6];
    expect(canaryScreen.teardown).toEqual([
      { name: 'auth-jwt-policy', config: { targetRouteName: 'routing-basic' } },
    ]);
    expect(canaryScreen.setup[0].name).toBe('progressive-delivery');
    expect(canaryScreen.setup[0].config.instanceName).toBe('skygate-canary');
    expect(canaryScreen.setup[0].config.gitopsName).toBe('progressive-delivery-walkthrough');
    expect(canaryScreen.steps.map(s => s.kind)).toEqual([
      'git-push',
      'wait-for-sync',
      'traffic-split',
      'promote',
      'traffic-split',
      'promote',
      'traffic-split',
    ]);
    expect(canaryScreen.steps[0].fieldPath).toBe('spec.template.spec.containers.0.env.3.value');
    expect(canaryScreen.steps[0].filePath).toBe(
      'usecases/progressive-delivery-walkthrough/rollout-skygate-canary.yaml',
    );

    const trafficSplitSteps = canaryScreen.steps.filter(s => s.kind === 'traffic-split');
    expect(trafficSplitSteps).toHaveLength(3);
    for (const step of trafficSplitSteps) {
      expect(step.url).toContain('/v1/meta');
    }

    expect(walkthrough.credentials['demo-viewer'].clientId).toBe('skygate');
    expect(walkthrough.preProvision.map(f => f.name)).toEqual([
      'skygate',
      'auth-jwt-realm',
      'argo-rollouts',
    ]);

    // FeatureManager.deploy() always injects its own default namespace (kgateway-system) into
    // a feature's config before construction unless the config already sets one - silently
    // defeating a feature's own `config.namespace || 'its-own-default'` fallback. Every
    // preProvision entry whose feature has its own namespace default must set it explicitly
    // here, the same way every profile-based addon already does in config/profiles/*.yaml.
    const argoRolloutsPreProvision = walkthrough.preProvision[2];
    expect(argoRolloutsPreProvision.config.namespace).toBe('argo-rollouts');

    const skygatePreProvision = walkthrough.preProvision[0];
    expect(skygatePreProvision.config.hostname).toBe('demo.kgw.lab.day0ops.com');

    const realmPreProvision = walkthrough.preProvision[1];
    expect(realmPreProvision.config.keycloakBaseUrl).toBe('https://keycloak.kgw.lab.day0ops.com');
  });
});
