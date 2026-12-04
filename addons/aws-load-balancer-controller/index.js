import { Feature } from '../../src/lib/feature.js';
import { KubernetesHelper, CommandRunner } from '../../src/lib/common.js';

const DEFAULT_CHART_VERSION = '3.6.2';

/** Installs the AWS Load Balancer Controller via its dedicated IRSA role. */
export class AwsLoadBalancerControllerFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.namespace = config.namespace || 'kube-system';
    this.chartVersion = config.version || DEFAULT_CHART_VERSION;
    this.clusterName = config.clusterName;
    this.serviceAccountRoleArn = config.serviceAccountRoleArn;
  }

  validate() {
    if (!this.clusterName) {
      throw new Error('aws-load-balancer-controller requires clusterName configuration');
    }
    if (!this.serviceAccountRoleArn) {
      throw new Error('aws-load-balancer-controller requires serviceAccountRoleArn configuration');
    }
    return true;
  }

  async deploy() {
    this.log('Installing aws-load-balancer-controller...', 'info');

    await CommandRunner.run('helm', ['repo', 'add', 'eks', 'https://aws.github.io/eks-charts'], {
      ignoreError: true,
    });
    await CommandRunner.run('helm', ['repo', 'update', 'eks'], { ignoreError: true });

    await KubernetesHelper.helm([
      'upgrade',
      '-i',
      'aws-load-balancer-controller',
      'eks/aws-load-balancer-controller',
      '-n',
      this.namespace,
      '--version',
      this.chartVersion,
      '--set',
      `clusterName=${this.clusterName}`,
      '--set',
      'serviceAccount.create=true',
      '--set',
      'serviceAccount.name=aws-load-balancer-controller',
      '--set',
      `serviceAccount.annotations.eks\\.amazonaws\\.com/role-arn=${this.serviceAccountRoleArn}`,
      '--wait',
      '--timeout',
      '5m',
    ]);

    await KubernetesHelper.waitForDeployment(
      this.namespace,
      'aws-load-balancer-controller',
      300,
      this.spinner,
    );

    this.log('aws-load-balancer-controller installed successfully', 'success');
  }

  async cleanup() {
    this.log('Cleaning up aws-load-balancer-controller...', 'info');
    await KubernetesHelper.helm(
      ['uninstall', 'aws-load-balancer-controller', '-n', this.namespace],
      {
        ignoreError: true,
      },
    );
    this.log('aws-load-balancer-controller cleaned up', 'success');
  }
}
