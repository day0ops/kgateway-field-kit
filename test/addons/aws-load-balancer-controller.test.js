// test/addons/aws-load-balancer-controller.test.js
import { test, expect, describe } from 'bun:test';
import { AwsLoadBalancerControllerFeature } from '../../addons/aws-load-balancer-controller/index.js';

describe('AwsLoadBalancerControllerFeature.validate', () => {
  test('throws when clusterName is missing', () => {
    const feature = new AwsLoadBalancerControllerFeature('aws-load-balancer-controller', {
      serviceAccountRoleArn: 'arn:aws:iam::123456789012:role/alb-controller',
    });
    expect(() => feature.validate()).toThrow(/clusterName/);
  });

  test('throws when serviceAccountRoleArn is missing', () => {
    const feature = new AwsLoadBalancerControllerFeature('aws-load-balancer-controller', {
      clusterName: 'demo',
    });
    expect(() => feature.validate()).toThrow(/serviceAccountRoleArn/);
  });

  test('passes when both are present', () => {
    const feature = new AwsLoadBalancerControllerFeature('aws-load-balancer-controller', {
      clusterName: 'demo',
      serviceAccountRoleArn: 'arn:aws:iam::123456789012:role/alb-controller',
    });
    expect(feature.validate()).toBe(true);
  });
});

describe('AwsLoadBalancerControllerFeature defaults', () => {
  test('defaults to the kube-system namespace and the pinned chart version', () => {
    const feature = new AwsLoadBalancerControllerFeature('aws-load-balancer-controller', {});
    expect(feature.namespace).toBe('kube-system');
    expect(feature.chartVersion).toBe('3.6.2');
  });
});
