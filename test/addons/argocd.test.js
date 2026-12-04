import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import bcrypt from 'bcryptjs';
import { ArgoCdFeature } from '../../addons/argocd/index.js';

describe('ArgoCdFeature.buildApplicationSet', () => {
  test('builds a git-directory-generator ApplicationSet from gitops config', () => {
    const feature = new ArgoCdFeature('argocd', {
      gitops: {
        repoURL: 'https://github.com/day0ops/kgateway-field-kit',
        targetRevision: 'main',
        basePath: 'usecases',
      },
    });
    const appSet = feature.buildApplicationSet();
    expect(appSet.kind).toBe('ApplicationSet');
    expect(appSet.metadata.namespace).toBe('argocd');
    expect(appSet.spec.generators[0].git.repoURL).toBe(
      'https://github.com/day0ops/kgateway-field-kit',
    );
    expect(appSet.spec.generators[0].git.revision).toBe('main');
    expect(appSet.spec.generators[0].git.directories[0].path).toBe('usecases/*');
    expect(appSet.spec.template.spec.source.path).toBe('usecases/{{path.basename}}');
    // Required so ArgoCD cascades the deletion of an Application's resources when the
    // generator stops producing it (e.g. its use-case directory is removed from git) -
    // without it, orphaned resources are left behind in the cluster.
    expect(appSet.spec.template.metadata.finalizers).toEqual([
      'resources-finalizer.argocd.argoproj.io',
    ]);
  });

  test('defaults targetRevision to main and basePath to usecases when omitted', () => {
    const feature = new ArgoCdFeature('argocd', {
      gitops: { repoURL: 'https://example.com/repo' },
    });
    const appSet = feature.buildApplicationSet();
    expect(appSet.spec.generators[0].git.revision).toBe('main');
    expect(appSet.spec.generators[0].git.directories[0].path).toBe('usecases/*');
  });
});

describe('ArgoCdFeature.buildHttpRoute', () => {
  test('routes the configured hostname to the argocd-server Service', () => {
    const feature = new ArgoCdFeature('argocd', { hostname: 'argocd.demo.example.com' });
    const route = feature.buildHttpRoute({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    expect(route.kind).toBe('HTTPRoute');
    expect(route.spec.parentRefs[0]).toEqual({ name: 'kgw-gateway', namespace: 'kgateway-system' });
    expect(route.spec.hostnames).toEqual(['argocd.demo.example.com']);
    expect(route.spec.rules[0].backendRefs[0]).toEqual({
      name: 'argocd-server',
      namespace: 'argocd',
      port: 80,
    });
  });
});

describe('ArgoCdFeature static', () => {
  test('is a post-gateway addon', () => {
    expect(ArgoCdFeature.REQUIRES_GATEWAY).toBe(true);
  });
});

describe('ArgoCdFeature.validate', () => {
  let origPassword;

  beforeEach(() => {
    origPassword = process.env.ARGOCD_ADMIN_PASSWORD;
    delete process.env.ARGOCD_ADMIN_PASSWORD;
  });

  afterEach(() => {
    if (origPassword === undefined) delete process.env.ARGOCD_ADMIN_PASSWORD;
    else process.env.ARGOCD_ADMIN_PASSWORD = origPassword;
  });

  test('throws when the admin password is unset', () => {
    const feature = new ArgoCdFeature('argocd', {});
    expect(() => feature.validate()).toThrow(/ARGOCD_ADMIN_PASSWORD/);
  });

  test('passes when set', () => {
    process.env.ARGOCD_ADMIN_PASSWORD = 'test-password';
    const feature = new ArgoCdFeature('argocd', {});
    expect(feature.validate()).toBe(true);
  });
});

describe('ArgoCdFeature.buildAdminPasswordHelmArgs', () => {
  let origPassword;

  beforeEach(() => {
    origPassword = process.env.ARGOCD_ADMIN_PASSWORD;
    process.env.ARGOCD_ADMIN_PASSWORD = 'test-password';
  });

  afterEach(() => {
    if (origPassword === undefined) delete process.env.ARGOCD_ADMIN_PASSWORD;
    else process.env.ARGOCD_ADMIN_PASSWORD = origPassword;
  });

  test('hashes the password with bcrypt rather than passing it as plaintext', () => {
    const feature = new ArgoCdFeature('argocd', {});
    const args = feature.buildAdminPasswordHelmArgs();
    const hashArg = args.find(a => a.startsWith('configs.secret.argocdServerAdminPassword='));
    const hash = hashArg.split('=').slice(1).join('=');
    expect(hash).not.toBe('test-password');
    expect(bcrypt.compareSync('test-password', hash)).toBe(true);
  });

  test('sets a valid ISO timestamp for the password mtime', () => {
    const feature = new ArgoCdFeature('argocd', {});
    const args = feature.buildAdminPasswordHelmArgs();
    const mtimeArg = args.find(a => a.startsWith('configs.secret.argocdServerAdminPasswordMtime='));
    const mtime = mtimeArg.split('=').slice(1).join('=');
    expect(new Date(mtime).toISOString()).toBe(mtime);
  });
});
