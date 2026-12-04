// test/lib/usecase-configs.test.js
import { test, expect, describe } from 'bun:test';
import { join } from 'path';
import { UseCaseManager } from '../../src/lib/usecases.js';

const EXPECTED = {
  'routing-canary': ['skygate', 'skygate', 'routing-canary'],
  'routing-grpc': ['skygate', 'routing-grpc'],
  'routing-transcoding': ['skygate', 'routing-transcoding'],
  'auth-jwt': ['auth-jwt-realm', 'skygate', 'auth-jwt-policy'],
  'observability-chaos': ['skygate', 'observability-chaos'],
  'portal-api': [
    'skygate',
    'auth-jwt-realm',
    'portal-api',
    'routing-transcoding',
    'portal-grpc-catalog',
    'portal-api-key-auth',
    'portal-rate-limit',
    'portal-frontend',
    'portal-demo-data',
  ],
};

describe('config/usecases/*.yaml', () => {
  for (const [name, expectedFeatureNames] of Object.entries(EXPECTED)) {
    test(`${name}.yaml loads, resolves {{env.*}} templates, and declares the expected features`, async () => {
      const useCase = await UseCaseManager.load(
        join(process.cwd(), 'config/usecases', `${name}.yaml`),
      );
      expect(useCase.features.map(f => f.name)).toEqual(expectedFeatureNames);
    });
  }

  test('routing-canary resolves its hostname template and declares two differently-weighted skygate instances', async () => {
    const useCase = await UseCaseManager.load(
      join(process.cwd(), 'config/usecases/routing-canary.yaml'),
    );
    expect(useCase.features[0].instanceName).toBe('skygate-v1');
    expect(useCase.features[1].instanceName).toBe('skygate-v2');
    const routeFeature = useCase.features[2];
    expect(routeFeature.config.hostname).toBe('skygate.kgw.lab.day0ops.com');
    expect(routeFeature.config.backends).toEqual([
      { name: 'skygate-v1', weight: 90 },
      { name: 'skygate-v2', weight: 10 },
    ]);
  });

  test('auth-jwt has no spec.gitops and no direct:true features - every feature applies live', async () => {
    const useCase = await UseCaseManager.load(join(process.cwd(), 'config/usecases/auth-jwt.yaml'));
    expect(useCase.gitops).toBeUndefined();
    expect(useCase.features.every(f => !f.direct)).toBe(true);
  });

  test("auth-jwt points the realm bootstrap at Keycloak's external hostname, not in-cluster DNS", async () => {
    const useCase = await UseCaseManager.load(join(process.cwd(), 'config/usecases/auth-jwt.yaml'));
    expect(useCase.features[0].config.keycloakBaseUrl).toBe('https://keycloak.kgw.lab.day0ops.com');
  });

  test('portal-api marks the realm-bootstrap feature direct:true', async () => {
    const useCase = await UseCaseManager.load(
      join(process.cwd(), 'config/usecases/portal-api.yaml'),
    );
    const realmFeature = useCase.features.find(f => f.name === 'auth-jwt-realm');
    expect(realmFeature.direct).toBe(true);
  });

  test('portal-api declares spec.gitops: true', async () => {
    const useCase = await UseCaseManager.load(
      join(process.cwd(), 'config/usecases/portal-api.yaml'),
    );
    expect(useCase.gitops).toBe(true);
  });

  test('portal-api declares spec.testWith: portal-api-key', async () => {
    const useCase = await UseCaseManager.load(
      join(process.cwd(), 'config/usecases/portal-api.yaml'),
    );
    expect(useCase.testWith).toBe('portal-api-key');
  });

  test("portal-api's REST and gRPC-transcoding routes share the same hostname", async () => {
    const useCase = await UseCaseManager.load(
      join(process.cwd(), 'config/usecases/portal-api.yaml'),
    );
    const restFeature = useCase.features.find(f => f.name === 'portal-api');
    const grpcFeature = useCase.features.find(f => f.name === 'routing-transcoding');
    expect(restFeature.config.hostname).toBe(grpcFeature.config.hostname);
    expect(restFeature.config.hostname).toBe('skygate.kgw.lab.day0ops.com');
  });
});
