import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  getProvisionerRunner,
  isProvisionerTypeSupported,
  getAvailableProvisionerTypes,
} from '../../src/lib/provisioner-runners/index.js';
import { TerraformCloudRunner } from '../../src/lib/provisioner-runners/terraform-cloud.js';
import { CommandRunner } from '../../src/lib/common.js';

describe('provisioner-runners registry', () => {
  test('eks resolves to TerraformCloudRunner', () => {
    expect(getProvisionerRunner('eks')).toBe(TerraformCloudRunner);
  });

  test('an unknown provisioner type throws', () => {
    expect(() => getProvisionerRunner('bogus')).toThrow(/Unknown provisioner type/);
  });

  test('isProvisionerTypeSupported reflects the registry', () => {
    expect(isProvisionerTypeSupported('eks')).toBe(true);
    expect(isProvisionerTypeSupported('bogus')).toBe(false);
  });

  test('getAvailableProvisionerTypes includes eks', () => {
    expect(getAvailableProvisionerTypes()).toContain('eks');
  });
});

describe('TerraformCloudRunner', () => {
  let tmpDir;
  let origEnv;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'kgw-tf-runner-'));
    origEnv = { ...process.env };
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    process.env = origEnv;
  });

  function makeRunner(provisionerOverrides = {}) {
    const clusters = [
      { name: 'demo', provisioner: { type: 'eks', owner: 'test-owner', ...provisionerOverrides } },
    ];
    return new TerraformCloudRunner('demo-profile', clusters, {
      outputDir: tmpDir,
      kubeconfigDir: join(tmpDir, 'kubeconfig'),
      autoApprove: true,
    });
  }

  test('constructor throws for an unsupported provisioner type', () => {
    const clusters = [{ name: 'demo', provisioner: { type: 'bogus' } }];
    expect(
      () =>
        new TerraformCloudRunner('demo-profile', clusters, {
          outputDir: tmpDir,
          kubeconfigDir: tmpDir,
        }),
    ).toThrow(/Unsupported provisioner type/);
  });

  test('validateEnvironment throws when required env vars are missing', () => {
    delete process.env.AWS_PROFILE;
    delete process.env.CLUSTER_OWNER;
    const runner = makeRunner({ owner: undefined });
    expect(() => runner.validateEnvironment()).toThrow(/Missing required environment variables/);
  });

  test('validateEnvironment passes when profile settings substitute for missing env vars', () => {
    delete process.env.AWS_PROFILE;
    delete process.env.CLUSTER_OWNER;
    const runner = makeRunner({ aws_profile: 'test-profile' });
    expect(() => runner.validateEnvironment()).not.toThrow();
  });

  test('resolveConfiguration applies defaults and profile overrides', () => {
    const runner = makeRunner({ nodes: { desired: 3, type: 't3.large' } });
    const config = runner.resolveConfiguration();
    expect(config.owner).toBe('test-owner');
    expect(config.desiredNodes).toBe(3);
    expect(config.nodeType).toBe('t3.large');
    expect(config.region).toBe('ap-southeast-2');
  });

  test('resolveConfiguration passes through node sleep schedule settings', () => {
    const runner = makeRunner({
      nodes: { desired: 2, min: 0 },
      enable_node_sleep_schedule: true,
      node_sleep_cron: '0 0 * * *',
      node_wake_cron: '0 1 * * *',
      node_sleep_timezone: 'America/New_York',
    });
    const config = runner.resolveConfiguration();
    expect(config.enableNodeSleepSchedule).toBe(true);
    expect(config.nodeSleepCron).toBe('0 0 * * *');
    expect(config.nodeWakeCron).toBe('0 1 * * *');
    expect(config.nodeSleepTimezone).toBe('America/New_York');
  });

  test('resolveConfiguration throws when enable_node_sleep_schedule is set but nodes.min is not 0', () => {
    const runner = makeRunner({
      nodes: { desired: 2 },
      enable_node_sleep_schedule: true,
    });
    expect(() => runner.resolveConfiguration()).toThrow(/nodes\.min: 0/);
  });

  test('writeTerraformVars writes a valid-looking terraform.tfvars file', () => {
    mkdirSync(join(tmpDir, 'tf-template'), { recursive: true });
    const runner = makeRunner();
    const config = runner.resolveConfiguration();
    runner.writeTerraformVars(config);

    const content = readFileSync(runner.varFile, 'utf8');
    expect(content).toContain('eks_cluster_name = "demo"');
    expect(content).toContain('eks_nodes = 2');
  });

  test('writeTerraformVars includes node sleep schedule vars when set', () => {
    mkdirSync(join(tmpDir, 'tf-template'), { recursive: true });
    const runner = makeRunner({
      nodes: { desired: 2, min: 0 },
      enable_node_sleep_schedule: true,
      node_sleep_cron: '0 0 * * *',
      node_wake_cron: '0 1 * * *',
      node_sleep_timezone: 'America/New_York',
    });
    const config = runner.resolveConfiguration();
    runner.writeTerraformVars(config);

    const content = readFileSync(runner.varFile, 'utf8');
    expect(content).toContain('enable_node_sleep_schedule = true');
    expect(content).toContain('node_sleep_cron = "0 0 * * *"');
    expect(content).toContain('node_wake_cron = "0 1 * * *"');
    expect(content).toContain('node_sleep_timezone = "America/New_York"');
  });
});

describe('TerraformCloudRunner.nodeSleep', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'kgw-tf-runner-nodesleep-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeRunner(provisionerOverrides = {}) {
    const clusters = [
      { name: 'demo', provisioner: { type: 'eks', owner: 'test-owner', ...provisionerOverrides } },
    ];
    return new TerraformCloudRunner('demo-profile', clusters, {
      outputDir: tmpDir,
      kubeconfigDir: join(tmpDir, 'kubeconfig'),
    });
  }

  test('throws when no terraform state file exists', async () => {
    const runner = makeRunner({ nodes: { desired: 2, min: 0 } });
    await expect(runner.nodeSleep('sleep')).rejects.toThrow(/No terraform state file found/);
  });

  test('throws on sleep when nodes.min is not 0', async () => {
    writeFileSync(join(tmpDir, 'terraform.tfstate'), '{}');
    const runner = makeRunner({ nodes: { desired: 2 } });
    await expect(runner.nodeSleep('sleep')).rejects.toThrow(/nodes\.min: 0/);
  });

  test('runs terraform init before shelling out to the node sleep script', async () => {
    writeFileSync(join(tmpDir, 'terraform.tfstate'), '{}');
    const runner = makeRunner({ nodes: { desired: 2, min: 0 } });

    const originalRun = CommandRunner.run;
    const calls = [];
    CommandRunner.run = async (command, args) => {
      calls.push({ command, args });
      return { stdout: '' };
    };

    try {
      await runner.nodeSleep('sleep', { dryRun: true });
    } finally {
      CommandRunner.run = originalRun;
    }

    expect(calls).toHaveLength(2);
    expect(calls[0].command).toBe('bash');
    expect(calls[0].args[1]).toContain('terraform -chdir=');
    expect(calls[0].args[1]).toContain('init');
    expect(calls[1].command).toContain('eks-node-sleep.sh');
  });
});
