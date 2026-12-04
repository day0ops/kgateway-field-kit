/** Validation and accessors for the Profile document kind. */
export const ProfileSchema = {
  /**
   * Validates a Profile document against the schema.
   * @param {object} profile - parsed YAML document
   * @param {string} [source] - label used to prefix error messages
   * @returns {{valid: boolean, errors: string[]}}
   */
  validate(profile, source = 'profile') {
    const errors = [];

    if (!profile.apiVersion) {
      errors.push(`${source}: Missing required field: apiVersion`);
    } else if (profile.apiVersion !== 'kgateway.demo/v1') {
      errors.push(
        `${source}: Invalid apiVersion: ${profile.apiVersion}. Expected: kgateway.demo/v1`,
      );
    }

    if (!profile.kind) {
      errors.push(`${source}: Missing required field: kind`);
    } else if (profile.kind !== 'Profile') {
      errors.push(`${source}: Invalid kind: ${profile.kind}. Expected: Profile`);
    }

    if (!profile.metadata) {
      errors.push(`${source}: Missing required field: metadata`);
    } else if (!profile.metadata.name) {
      errors.push(`${source}: Missing required field: metadata.name`);
    }

    if (!profile.spec) {
      errors.push(`${source}: Missing required field: spec`);
    }

    return { valid: errors.length === 0, errors };
  },

  /**
   * Validates a Profile document and returns its spec.
   * @throws {Error} if the document is not an object or fails validation
   */
  normalize(profile, source = 'profile') {
    if (!profile || typeof profile !== 'object') {
      throw new Error(`${source}: Invalid profile document`);
    }

    const validation = this.validate(profile, source);
    if (!validation.valid) {
      throw new Error(`Profile validation failed:\n  - ${validation.errors.join('\n  - ')}`);
    }

    return profile.spec || {};
  },

  /** @returns {?string} metadata.name, or null */
  getName(profile) {
    return profile.metadata?.name || null;
  },

  /** @returns {?string} trimmed metadata.description, or null */
  getDescription(profile) {
    const description = profile.metadata?.description;
    if (!description) return null;
    return typeof description === 'string' ? description.trim() : String(description).trim();
  },

  /** @returns {?string} the first non-blank line of the description, or null */
  getDescriptionSummary(profile) {
    const description = this.getDescription(profile);
    if (!description) return null;
    const firstLine = description
      .split('\n')
      .map(line => line.trim())
      .find(Boolean);
    return firstLine || null;
  },
};
