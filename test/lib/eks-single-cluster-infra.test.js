import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import yaml from 'js-yaml';
import { InfraSchema } from '../../src/lib/infra-schema.js';

describe('config/infra/eks-single-cluster.yaml', () => {
  test('parses and passes InfraSchema validation', () => {
    const content = readFileSync(
      join(process.cwd(), 'config/infra/eks-single-cluster.yaml'),
      'utf8',
    );
    const doc = yaml.load(content);
    const { valid, errors } = InfraSchema.validate(doc);
    expect(errors).toEqual([]);
    expect(valid).toBe(true);
  });

  test('binds to the aws-dev environment and the eks provider', () => {
    const content = readFileSync(
      join(process.cwd(), 'config/infra/eks-single-cluster.yaml'),
      'utf8',
    );
    const doc = yaml.load(content);
    expect(InfraSchema.getProvider(doc)).toBe('eks');
    expect(InfraSchema.getEnvironment(doc)).toBe('aws-dev');
    expect(InfraSchema.getManagementCluster(doc).name).toBe('demo');
  });

  test('enables the node sleep schedule with nodes.min: 0', () => {
    const content = readFileSync(
      join(process.cwd(), 'config/infra/eks-single-cluster.yaml'),
      'utf8',
    );
    const doc = yaml.load(content);
    const settings = InfraSchema.getSettings(doc);
    expect(settings.nodes.min).toBe(0);
    expect(settings.enable_node_sleep_schedule).toBe(true);
  });

  test('sets the node sleep schedule timezone to match its default region', () => {
    const content = readFileSync(
      join(process.cwd(), 'config/infra/eks-single-cluster.yaml'),
      'utf8',
    );
    const doc = yaml.load(content);
    const settings = InfraSchema.getSettings(doc);
    expect(settings.node_sleep_timezone).toBe('Australia/Sydney');
  });
});
