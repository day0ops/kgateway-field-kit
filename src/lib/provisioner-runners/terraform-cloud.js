import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, mkdirSync, copyFileSync, writeFileSync, readFileSync } from 'fs';
import { BaseProvisionerRunner } from './base.js';
import { TerraformRunner, EnvFileWriter } from '../provisioner.js';
import { Logger, CommandRunner } from '../common.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../../..');
const ENVIRONMENTS_DIR = join(
  PROJECT_ROOT,
  'cloud-provisioner',
  'terraform-cloud-provisioner',
  'environments',
);
const NODE_SLEEP_SCRIPT = join(
  PROJECT_ROOT,
  'cloud-provisioner',
  'terraform-cloud-provisioner',
  'scripts',
  'eks-node-sleep.sh',
);

const PROVIDER_CONFIGS = {
  eks: {
    environment: 'eks',
    outputPrefix: 'eks',
    label: 'EKS',
    defaultRegion: 'ap-southeast-2',
    defaultNodeType: 't3.xlarge',
    requiredEnv: ['AWS_PROFILE'],
    generateVars(config, dnsConfig) {
      const vars = {
        owner: config.owner,
        aws_profile: config.awsProfile,
        eks_region: config.region,
        eks_cluster_count: config.clusterCount,
        eks_cluster_name: config.clusterName,
        eks_nodes: config.desiredNodes,
        eks_node_type: config.nodeType,
        eks_min_nodes: config.minNodes,
        eks_max_nodes: config.maxNodes,
        eks_private_nodes: config.privateNodes ?? false,
      };
      if (config.team) vars.team = config.team;
      if (config.purpose) vars.purpose = config.purpose;
      if (config.kubernetesVersion) vars.kubernetes_version = config.kubernetesVersion;
      if (config.enableNodeSleepSchedule !== undefined)
        vars.enable_node_sleep_schedule = config.enableNodeSleepSchedule;
      if (config.nodeSleepCron) vars.node_sleep_cron = config.nodeSleepCron;
      if (config.nodeWakeCron) vars.node_wake_cron = config.nodeWakeCron;
      if (config.nodeSleepTimezone) vars.node_sleep_timezone = config.nodeSleepTimezone;
      if (dnsConfig?.provider === 'route53' && dnsConfig?.parentZone) {
        vars.enable_dns = true;
        vars.dns_parent_zone_id = dnsConfig.parentZone.hostedZoneId;
        vars.dns_parent_domain = dnsConfig.parentZone.domain;
        vars.dns_child_zone_name = dnsConfig.childZone;
      }
      return vars;
    },
  },
};

/** Provisions clusters via the bundled Terraform environments under cloud-provisioner/terraform-cloud-provisioner. */
export class TerraformCloudRunner extends BaseProvisionerRunner {
  static get type() {
    return 'terraform-cloud';
  }

  /** @returns {string[]} provider types this runner can handle (keys of PROVIDER_CONFIGS) */
  static get supportedTypes() {
    return Object.keys(PROVIDER_CONFIGS);
  }

  static ENV_TO_SETTINGS = {
    CLUSTER_OWNER: 'owner',
    AWS_PROFILE: 'aws_profile',
  };

  /** @throws {Error} if the first cluster's provisioner type has no matching PROVIDER_CONFIGS entry */
  constructor(profileName, clusters, options = {}) {
    super(profileName, clusters, options);

    this.providerType = clusters[0]?.provisioner?.type;
    this.providerConfig = PROVIDER_CONFIGS[this.providerType];

    if (!this.providerConfig) {
      const available = Object.keys(PROVIDER_CONFIGS).join(', ');
      throw new Error(
        `Unsupported provisioner type '${this.providerType}' for TerraformCloudRunner. Supported: ${available}`,
      );
    }

    this.terraformDir = join(ENVIRONMENTS_DIR, this.providerConfig.environment);
    this.tfTemplateDir = join(this.outputDir, 'tf-template');
    this.stateFile = join(this.outputDir, 'terraform.tfstate');
    this.varFile = join(this.tfTemplateDir, 'terraform.tfvars');
  }

  /** Logs an info message prefixed with this provider's label (overrides the generic runner-type prefix). */
  logInfo(message) {
    Logger.info(`[${this.providerConfig.label}] ${message}`);
  }

  /** Logs a debug message prefixed with this provider's label. */
  logDebug(message) {
    Logger.debug(`[${this.providerConfig.label}] ${message}`);
  }

  /** Logs a warning message prefixed with this provider's label. */
  logWarn(message) {
    Logger.warn(`[${this.providerConfig.label}] ${message}`);
  }

  /** Logs an error message prefixed with this provider's label. */
  logError(message) {
    Logger.error(`[${this.providerConfig.label}] ${message}`);
  }

  /**
   * Runs `terraform init`/`apply` to provision the configured clusters and extracts connection info.
   * @returns {Promise<{clusters: object[], dns: ?object}>}
   */
  async provision() {
    this.validateEnvironment();
    this.logDebug(
      `Provisioning ${this.clusters.length} ${this.providerConfig.label} cluster${this.clusters.length === 1 ? '' : 's'}`,
    );

    if (!existsSync(this.terraformDir)) {
      throw new Error(`Terraform environment not found: ${this.terraformDir}`);
    }

    this.ensureDirectories();
    const config = this.resolveConfiguration();
    this.writeTerraformVars(config);
    this.writeEnvFile(config);

    const terraform = new TerraformRunner(this.terraformDir);
    await terraform.init();
    await terraform.apply(this.varFile, this.stateFile, { autoApprove: true });

    const clusterResults = await this.extractClusterInfo(terraform, config);
    this.updateEnvFile(config, clusterResults);
    const dnsOutputs = await this.extractDnsInfo(terraform);

    return { clusters: clusterResults, dns: dnsOutputs };
  }

  /** Runs `terraform destroy` for the configured clusters, a no-op if no terraform state file exists. */
  async destroy() {
    this.validateEnvironment();
    this.logDebug(
      `Destroying ${this.clusters.length} ${this.providerConfig.label} cluster${this.clusters.length === 1 ? '' : 's'}`,
    );

    if (!existsSync(this.stateFile)) {
      this.logWarn('No terraform state file found. Nothing to destroy.');
      return;
    }

    const terraform = new TerraformRunner(this.terraformDir);
    await terraform.init();
    await terraform.destroy(this.varFile, this.stateFile, { autoApprove: true });
  }

  /**
   * On-demand worker node sleep/wake, independent of the Terraform-managed
   * recurring schedule. Shells out to the submodule's eks-node-sleep.sh,
   * auto-filling the wake min/max/desired and AWS profile/region from this
   * profile's resolved config, and pointing it at this profile's state file
   * (which lives outside the environment directory the script defaults to).
   */
  async nodeSleep(action, options = {}) {
    if (!existsSync(this.stateFile)) {
      throw new Error(
        `No terraform state file found for '${this.profileName}'. Provision it first.`,
      );
    }

    const config = this.resolveConfiguration();

    if (action === 'sleep' && config.minNodes !== 0) {
      throw new Error(
        `Cannot sleep '${this.profileName}': nodes.min is ${config.minNodes}, but AWS requires desired_capacity >= min_size. Set spec.settings.nodes.min: 0.`,
      );
    }

    const terraform = new TerraformRunner(this.terraformDir);
    await terraform.init();

    const { clusterIndex, dryRun = false } = options;
    const indices =
      clusterIndex !== undefined ? [clusterIndex] : [...Array(config.clusterCount).keys()];

    for (const index of indices) {
      const args = [this.terraformDir, String(index), action];
      if (action === 'wake') {
        args.push(
          '--min',
          String(config.minNodes),
          '--max',
          String(config.maxNodes),
          '--desired',
          String(config.desiredNodes),
        );
      }
      if (config.awsProfile) args.push('--profile', config.awsProfile);
      if (config.region) args.push('--region', config.region);
      if (dryRun) args.push('--dry-run');

      this.logInfo(`${action === 'sleep' ? 'Sleeping' : 'Waking'} cluster index ${index}...`);
      const result = await CommandRunner.run(NODE_SLEEP_SCRIPT, args, {
        env: { TF_CLI_ARGS_output: `-state=${this.stateFile}` },
      });
      if (result.stdout) this.logInfo(result.stdout);
    }
  }

  /** Creates the output, terraform-template and kubeconfig directories if they don't exist. */
  ensureDirectories() {
    for (const dir of [this.outputDir, this.tfTemplateDir, this.kubeconfigDir]) {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    }
  }

  /**
   * Checks that required environment variables (or equivalent profile settings) are present.
   * @throws {Error} listing the missing variables and how to set them
   */
  validateEnvironment() {
    const provisioner = this.clusters[0]?.provisioner || {};
    const allRequired = ['CLUSTER_OWNER', ...(this.providerConfig.requiredEnv || [])];

    const missing = allRequired.filter(envKey => {
      const settingsKey = TerraformCloudRunner.ENV_TO_SETTINGS[envKey];
      if (settingsKey && provisioner[settingsKey]) return false;
      return !process.env[envKey];
    });

    if (missing.length > 0) {
      const lines = [
        `Missing required environment variables for ${this.providerConfig.label}:`,
        ...missing.map(v => `  - ${v}`),
        '',
        'Set them via environment or in the infra profile spec.settings:',
        ...missing.map(v => {
          const key = TerraformCloudRunner.ENV_TO_SETTINGS[v];
          return key ? `  export ${v}=<value>  (or spec.settings.${key})` : `  export ${v}=<value>`;
        }),
      ];
      throw new Error(lines.join('\n'));
    }
  }

  /** @returns {object} a flat config object derived from the first cluster's provisioner settings, env vars and provider defaults */
  resolveConfiguration() {
    const firstCluster = this.clusters[0];
    const provisioner = firstCluster.provisioner || {};
    const pc = this.providerConfig;
    const nodesCfg = provisioner.nodes || {};
    const desiredNodes = nodesCfg.desired ?? 2;
    const minNodes = nodesCfg.min ?? Math.max(1, desiredNodes - 1);

    if (provisioner.enable_node_sleep_schedule && minNodes !== 0) {
      throw new Error(
        `enable_node_sleep_schedule requires spec.settings.nodes.min: 0 (got ${minNodes})`,
      );
    }

    return {
      owner: provisioner.owner || process.env.CLUSTER_OWNER,
      region: provisioner.region || pc.defaultRegion,
      team: provisioner.team || process.env.TEAM || undefined,
      purpose: provisioner.purpose || process.env.PURPOSE || undefined,
      awsProfile: provisioner.aws_profile || process.env.AWS_PROFILE,
      clusterName: provisioner.cluster_name || firstCluster.name || this.profileName,
      clusterCount: this.clusters.length,
      desiredNodes,
      nodeType: nodesCfg.type || pc.defaultNodeType,
      minNodes,
      maxNodes: nodesCfg.max ?? desiredNodes + 2,
      privateNodes: nodesCfg.private,
      kubernetesVersion:
        provisioner.kubernetes_version || process.env.KUBERNETES_VERSION || undefined,
      enableNodeSleepSchedule: provisioner.enable_node_sleep_schedule,
      nodeSleepCron: provisioner.node_sleep_cron,
      nodeWakeCron: provisioner.node_wake_cron,
      nodeSleepTimezone: provisioner.node_sleep_timezone,
    };
  }

  /** Renders resolved config into a terraform.tfvars file at `this.varFile`. */
  writeTerraformVars(config) {
    const vars = this.providerConfig.generateVars(config, this.dnsConfig);
    const lines = [
      `# Generated by kgwfk CLI`,
      `# Profile: ${this.profileName}`,
      `# Provider: ${this.providerConfig.label}`,
      ``,
    ];

    for (const [key, value] of Object.entries(vars)) {
      if (value === undefined || value === null) continue;
      lines.push(`${key} = ${formatTfValue(value)}`);
    }

    lines.push('');
    writeFileSync(this.varFile, lines.join('\n'));
    this.logInfo(`Terraform variables written to ${this.varFile}`);
  }

  /** Writes the initial env.sh/.env files with provisioning inputs (profile, provider, owner, region). */
  writeEnvFile(config) {
    const envVars = [
      { key: 'INFRA_PROFILE', value: this.profileName },
      { key: 'PROVISIONER_TYPE', value: this.providerType },
      { key: 'CLUSTER_OWNER', value: config.owner },
      { key: 'REGION', value: config.region },
    ];
    if (config.awsProfile) envVars.push({ key: 'AWS_PROFILE', value: config.awsProfile });
    EnvFileWriter.writeEnvFiles(this.outputDir, envVars);
  }

  /**
   * Reads terraform outputs (contexts, cluster names, kubeconfigs, IAM/network info) and copies
   * each cluster's kubeconfig into the profile's kubeconfig directory.
   * @returns {Promise<object[]>} per-cluster connection info
   */
  async extractClusterInfo(terraform, config) {
    const prefix = this.providerConfig.outputPrefix;
    const results = [];
    const kubeconfigFiles = [];

    const contexts = await terraform.getOutput(this.stateFile, `${prefix}_kubeconfig_context`);
    const clusterNames = await terraform.getOutput(this.stateFile, `${prefix}_cluster_name`);
    const kubeconfigJoined = await terraform.getOutput(this.stateFile, `${prefix}_kubeconfig`);
    const albRoleArns = await terraform.getOutput(
      this.stateFile,
      `${prefix}_aws_load_balancer_controller_role_arns`,
    );
    const natGatewayIps = await terraform.getOutput(
      this.stateFile,
      `${prefix}_nat_gateway_public_ips`,
    );

    const kubeconfigPaths = kubeconfigJoined
      ? String(kubeconfigJoined).split(':').filter(Boolean)
      : [];
    const contextList = Array.isArray(contexts) ? contexts : [];
    const nameList = Array.isArray(clusterNames) ? clusterNames : [];
    const albRoleArnList = Array.isArray(albRoleArns) ? albRoleArns : [];
    const natGatewayIpList = Array.isArray(natGatewayIps) ? natGatewayIps : [];

    for (let i = 0; i < config.clusterCount; i++) {
      const cluster = this.clusters[i] || {};
      const clusterLabel = cluster.name || `cluster-${i + 1}`;

      let kubeconfigPath = null;
      if (kubeconfigPaths[i] && existsSync(kubeconfigPaths[i])) {
        kubeconfigPath = join(this.kubeconfigDir, `${clusterLabel}.yaml`);
        copyFileSync(kubeconfigPaths[i], kubeconfigPath);
        kubeconfigFiles.push(kubeconfigPath);
      }

      results.push({
        name: clusterLabel,
        context: contextList[i] || null,
        cluster: nameList[i] || null,
        kubeconfig: kubeconfigPath,
        provisioned: true,
        ...(albRoleArnList[i] ? { iam: { albControllerRoleArn: albRoleArnList[i] } } : {}),
        ...(natGatewayIpList[i] ? { network: { natGatewayIp: natGatewayIpList[i] } } : {}),
      });
    }

    if (kubeconfigFiles.length > 0) {
      const currentKubeconfig = process.env.KUBECONFIG || '';
      const existingParts = currentKubeconfig
        ? currentKubeconfig.split(':').filter(p => p && !p.startsWith(this.kubeconfigDir))
        : [];
      const parts = [...new Set([...existingParts, ...kubeconfigFiles])];
      this.appendEnvVar('KUBECONFIG', parts.join(':'));
    }

    return results;
  }

  /**
   * Reads DNS-related terraform outputs when DNS is configured for this profile.
   * @returns {Promise<?object>} DNS zone info, or null if DNS isn't configured or has no zone output
   */
  async extractDnsInfo(terraform) {
    if (!this.dnsConfig) return null;
    const prefix = this.providerConfig.outputPrefix;

    try {
      const zoneId = await terraform.getOutput(this.stateFile, `${prefix}_dns_zone_id`);
      const zoneName = await terraform.getOutput(this.stateFile, `${prefix}_dns_zone_name`);
      const nameservers = await terraform.getOutput(this.stateFile, `${prefix}_dns_nameservers`);

      if (!zoneId) return null;

      return {
        enabled: true,
        zoneId: zoneId || null,
        zoneName: zoneName || null,
        nameservers: Array.isArray(nameservers) ? nameservers : [],
      };
    } catch {
      this.logWarn('Could not extract DNS outputs from Terraform state');
      return null;
    }
  }

  /** Appends per-cluster context/cluster-name/kubeconfig env vars to the already-written env files. */
  updateEnvFile(config, results) {
    const additionalVars = [];
    for (const result of results) {
      const envPrefix = result.name.toUpperCase().replace(/-/g, '_');
      if (result.context)
        additionalVars.push({ key: `${envPrefix}_CONTEXT`, value: result.context });
      if (result.cluster)
        additionalVars.push({ key: `${envPrefix}_CLUSTER`, value: result.cluster });
      if (result.kubeconfig)
        additionalVars.push({ key: `${envPrefix}_KUBECONFIG`, value: result.kubeconfig });
    }
    if (additionalVars.length > 0) this.appendEnvVars(additionalVars);
  }

  /** Appends a single env var to the existing env.sh/.env files. */
  appendEnvVar(key, value) {
    this.appendEnvVars([{ key, value }]);
  }

  /** Appends key/value pairs to the existing env.sh/.env files, if they exist. */
  appendEnvVars(vars) {
    const envShPath = join(this.outputDir, 'env.sh');
    const envDotenvPath = join(this.outputDir, '.env');

    let envShContent = '';
    let envDotenvContent = '';

    for (const { key, value } of vars) {
      if (value !== null && value !== undefined) {
        envShContent += `export ${key}="${String(value).replace(/"/g, '\\"')}"\n`;
        envDotenvContent += `${key}=${EnvFileWriter.escapeEnvValue(value)}\n`;
      }
    }

    if (existsSync(envShPath)) {
      writeFileSync(envShPath, readFileSync(envShPath, 'utf8') + envShContent);
    }
    if (existsSync(envDotenvPath)) {
      writeFileSync(envDotenvPath, readFileSync(envDotenvPath, 'utf8') + envDotenvContent);
    }
  }
}

function formatTfValue(value) {
  if (typeof value === 'string') return `"${value}"`;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .map(([k, v]) => `    ${k} = ${formatTfValue(v)}`)
      .join('\n');
    return `{\n${entries}\n  }`;
  }
  return `"${value}"`;
}
