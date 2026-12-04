import { test, expect, describe } from 'bun:test';
import { spawnSync } from 'child_process';
import {
  envVarsFor,
  generate,
  cleanup,
} from '../../addons/aws-load-balancer-controller/runbook.js';

/** The argv a shell passes to the `helm` line carrying `needle`, with `helm` replaced by printf. */
function shellArgs(md, needle) {
  const block = md.match(/```bash\n([\s\S]*?)```/g).find(b => b.includes(needle));
  // Only the install command is evaluated, never the repo setup commands before it.
  const install = block.slice(block.indexOf('helm upgrade')).replace(/```/g, '');
  const script = install.replace(/^helm upgrade /, 'printf "%s\\n" ');
  const env = { PATH: process.env.PATH, ARGOCD_ADMIN_PASSWORD: 'x', ARGOCD_VERSION: '1' };
  return spawnSync('bash', ['-c', script], { env, encoding: 'utf8' }).stdout.split('\n');
}

describe('addons/aws-load-balancer-controller/runbook.js', () => {
  test('envVarsFor declares no required env vars - clusterName/roleArn come from profile config', () => {
    expect(envVarsFor({})).toEqual([]);
  });

  test('generate includes the eks helm repo/chart and the resolved clusterName/serviceAccountRoleArn', async () => {
    const md = await generate({
      version: '3.6.2',
      namespace: 'kube-system',
      clusterName: 'demo',
      serviceAccountRoleArn: 'arn:aws:iam::123:role/alb',
    });
    expect(md).toContain('helm repo add eks https://aws.github.io/eks-charts');
    expect(md).toContain('eks/aws-load-balancer-controller');
    expect(md).toContain('clusterName=demo');
    expect(md).toContain('role-arn=arn:aws:iam::123:role/alb');
  });

  test('generate references the exported AWS_LOAD_BALANCER_CONTROLLER_VERSION env var instead of hardcoding the resolved version', async () => {
    const md = await generate({
      version: '3.6.2',
      namespace: 'kube-system',
      clusterName: 'demo',
      serviceAccountRoleArn: 'arn:aws:iam::123:role/alb',
    });
    expect(md).toContain('--version ${AWS_LOAD_BALANCER_CONTROLLER_VERSION}');
    expect(md).not.toContain('--version 3.6.2');
  });

  test('the shell hands helm the escaped-dot annotation key it needs, backslashes intact', async () => {
    const md = await generate({
      version: '3.6.2',
      namespace: 'kube-system',
      clusterName: 'demo',
      serviceAccountRoleArn: 'arn:aws:iam::123:role/alb',
    });
    expect(shellArgs(md, 'role-arn')).toContain(
      'serviceAccount.annotations.eks\\.amazonaws\\.com/role-arn=arn:aws:iam::123:role/alb',
    );
  });

  test('cleanup uninstalls the helm release', () => {
    expect(cleanup({ namespace: 'kube-system' })).toContain(
      'helm uninstall aws-load-balancer-controller -n kube-system',
    );
  });
});
