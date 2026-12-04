const VALID_PROVIDERS = ['eks'];
const VALID_ROLES = ['management', 'workload', 'gateway'];

/** Validation and accessors for the InfraProfile document kind. */
export const InfraSchema = {
  /**
   * Validates an InfraProfile document against the schema.
   * @param {object} infraProfile - parsed YAML document
   * @returns {{valid: boolean, errors: string[]}}
   */
  validate(infraProfile) {
    const errors = [];

    if (!infraProfile.apiVersion) {
      errors.push('Missing required field: apiVersion');
    } else if (infraProfile.apiVersion !== 'kgateway.demo/v1') {
      errors.push(`Invalid apiVersion: ${infraProfile.apiVersion}. Expected: kgateway.demo/v1`);
    }

    if (!infraProfile.kind) {
      errors.push('Missing required field: kind');
    } else if (infraProfile.kind !== 'InfraProfile') {
      errors.push(`Invalid kind: ${infraProfile.kind}. Expected: InfraProfile`);
    }

    if (!infraProfile.metadata) {
      errors.push('Missing required field: metadata');
    } else if (!infraProfile.metadata.name) {
      errors.push('Missing required field: metadata.name');
    }

    if (!infraProfile.spec) {
      errors.push('Missing required field: spec');
    } else {
      if (!infraProfile.spec.provider) {
        errors.push('Missing required field: spec.provider');
      } else if (!VALID_PROVIDERS.includes(infraProfile.spec.provider)) {
        errors.push(
          `Invalid provider: ${infraProfile.spec.provider}. Valid values: ${VALID_PROVIDERS.join(', ')}`,
        );
      }

      if (!infraProfile.spec.clusters || !Array.isArray(infraProfile.spec.clusters)) {
        errors.push('Missing or invalid field: spec.clusters (must be an array)');
      } else if (infraProfile.spec.clusters.length === 0) {
        errors.push('spec.clusters must contain at least one cluster');
      } else {
        const names = new Set();
        infraProfile.spec.clusters.forEach((cluster, index) => {
          const prefix = `spec.clusters[${index}]`;
          if (!cluster.name) {
            errors.push(`${prefix}: Missing required field: name`);
          } else {
            if (names.has(cluster.name)) {
              errors.push(`${prefix}: Duplicate cluster name: ${cluster.name}`);
            }
            names.add(cluster.name);
          }

          if (cluster.role && !VALID_ROLES.includes(cluster.role)) {
            errors.push(
              `${prefix}: Invalid role: ${cluster.role}. Valid values: ${VALID_ROLES.join(', ')}`,
            );
          }
        });
      }
    }

    return { valid: errors.length === 0, errors };
  },

  /** @returns {object[]} all clusters defined in spec.clusters, or [] */
  getAllClusters(infraProfile) {
    return infraProfile.spec?.clusters || [];
  },

  /** @returns {?string} spec.provider, or null */
  getProvider(infraProfile) {
    return infraProfile.spec?.provider || null;
  },

  /** @returns {?string} spec.region, or null */
  getRegion(infraProfile) {
    return infraProfile.spec?.region || null;
  },

  /** @returns {object} spec.settings, or {} */
  getSettings(infraProfile) {
    return infraProfile.spec?.settings || {};
  },

  /** @returns {object[]} clusters whose `role` matches */
  getClustersByRole(infraProfile, role) {
    return (infraProfile.spec?.clusters || []).filter(c => c.role === role);
  },

  /** @returns {?object} the first cluster with role 'management', or null */
  getManagementCluster(infraProfile) {
    const mgmt = this.getClustersByRole(infraProfile, 'management');
    return mgmt.length > 0 ? mgmt[0] : null;
  },

  /** @returns {?string} spec.environment, or null */
  getEnvironment(infraProfile) {
    return infraProfile.spec?.environment || null;
  },

  /** @returns {string[]} supported values for spec.provider */
  getValidProviders() {
    return [...VALID_PROVIDERS];
  },

  /** @returns {string[]} supported values for a cluster's role */
  getValidRoles() {
    return [...VALID_ROLES];
  },
};
