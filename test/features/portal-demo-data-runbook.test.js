import { test, expect, describe } from 'bun:test';
import { envVarsFor, generate, cleanup } from '../../features/portal-demo-data/runbook.js';

describe('features/portal-demo-data/runbook.js', () => {
  test('envVarsFor declares SKYGATE_DEMO_PASSWORD as required', () => {
    expect(envVarsFor({})).toEqual([
      { name: 'SKYGATE_DEMO_PASSWORD', required: true, description: expect.any(String) },
    ]);
  });

  test('generate describes seeding Portal teams/apps without emitting a Kubernetes resource', () => {
    const md = generate({
      teams: [
        { teamName: 'Flight Ops', appName: 'Flights Dashboard', apiProductId: 'skygate-flights' },
      ],
    });
    expect(md).toContain('Flight Ops');
    expect(md).toContain('Flights Dashboard');
    expect(md).not.toContain('apiVersion:');
  });

  test('generate renders a real curl sequence: owner login, registration, team/app/subscription creation and admin approval', () => {
    const md = generate({
      realm: 'kgateway-portal',
      clientId: 'skygate-portal',
      keycloakBaseUrl: 'https://${DOMAINS_CORE_KEYCLOAK}',
      portalApiUrl: 'https://${DOMAINS_APP_SKYGATE_PORTAL}/v1',
      adminUsername: 'skygate-admin',
      teams: [
        {
          owner: 'skygate-joe',
          teamName: 'Flight Ops',
          appName: 'Flights Dashboard',
          apiProductId: 'skygate-flights',
        },
        {
          owner: 'skygate-mike',
          teamName: 'Lookup Services',
          appName: 'Lookup Client',
          apiProductId: 'skygate-flight-lookup',
        },
      ],
    });

    // Password-grant login, using the shared demo password placeholder - never a literal.
    expect(md).toContain(
      'curl -s -X POST "https://${DOMAINS_CORE_KEYCLOAK}/realms/kgateway-portal/protocol/openid-connect/token"',
    );
    expect(md).toContain('-d client_id=skygate-portal');
    expect(md).toContain('--data-urlencode "username=skygate-joe"');
    expect(md).toContain('--data-urlencode "username=skygate-mike"');
    expect(md).toContain('--data-urlencode "username=skygate-admin"');
    expect(md).toContain('--data-urlencode "password=${SKYGATE_DEMO_PASSWORD}"');

    // Registration (GET /me).
    expect(md).toContain('curl -s "https://${DOMAINS_APP_SKYGATE_PORTAL}/v1/me"');

    // Team/app/subscription creation and admin approval.
    expect(md).toContain('"https://${DOMAINS_APP_SKYGATE_PORTAL}/v1/teams"');
    expect(md).toContain('"name":"Flight Ops"');
    expect(md).toContain('"name":"Lookup Services"');
    expect(md).toContain('/teams');
    expect(md).toContain('/apps"');
    expect(md).toContain('"name":"Flights Dashboard"');
    expect(md).toContain('/subscriptions"');
    expect(md).toContain('"apiProductId":"skygate-flights"');
    expect(md).toContain('/approve"');

    expect(md).not.toContain('apiVersion:');
  });

  test('generate never leaks a hardcoded demo password literal', () => {
    const md = generate({
      realm: 'kgateway-portal',
      clientId: 'skygate-portal',
      portalApiUrl: 'https://portal.example.com/v1',
      adminUsername: 'skygate-admin',
      teams: [
        {
          owner: 'skygate-joe',
          teamName: 'Flight Ops',
          appName: 'Flights Dashboard',
          apiProductId: 'skygate-flights',
        },
      ],
    });
    expect(md).not.toContain('demo-viewer-pw');
    expect(md).not.toContain('demo-admin-pw');
    expect(md).not.toContain('shared-demo-pw');
  });

  test("cleanup is a no-op, like the live feature's", () => {
    expect(cleanup({})).toBe('');
  });
});
