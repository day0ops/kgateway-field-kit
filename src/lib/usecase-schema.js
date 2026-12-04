/** Validation and accessors for the UseCase document kind. */
export const UseCaseSchema = {
  /**
   * Validates a UseCase document against the schema.
   * @param {object} useCase - parsed YAML document
   * @param {string} [source] - label used to prefix error messages
   * @returns {{valid: boolean, errors: string[]}}
   */
  validate(useCase, source = 'usecase') {
    const errors = [];

    if (!useCase.apiVersion) {
      errors.push(`${source}: Missing required field: apiVersion`);
    } else if (useCase.apiVersion !== 'kgateway.demo/v1') {
      errors.push(
        `${source}: Invalid apiVersion: ${useCase.apiVersion}. Expected: kgateway.demo/v1`,
      );
    }

    if (!useCase.kind) {
      errors.push(`${source}: Missing required field: kind`);
    } else if (useCase.kind !== 'UseCase') {
      errors.push(`${source}: Invalid kind: ${useCase.kind}. Expected: UseCase`);
    }

    if (!useCase.metadata) {
      errors.push(`${source}: Missing required field: metadata`);
    } else if (!useCase.metadata.name) {
      errors.push(`${source}: Missing required field: metadata.name`);
    }

    if (!useCase.spec) {
      errors.push(`${source}: Missing required field: spec`);
    }

    return { valid: errors.length === 0, errors };
  },

  /**
   * Validates a UseCase document and returns its spec.
   * @throws {Error} if the document is not an object or fails validation
   */
  normalize(useCase, source = 'usecase') {
    if (!useCase || typeof useCase !== 'object') {
      throw new Error(`${source}: Invalid usecase document`);
    }

    const validation = this.validate(useCase, source);
    if (!validation.valid) {
      throw new Error(`UseCase validation failed:\n  - ${validation.errors.join('\n  - ')}`);
    }

    return useCase.spec || {};
  },

  /** @returns {?string} metadata.name, or null */
  getName(useCase) {
    return useCase.metadata?.name || null;
  },

  /** @returns {?string} trimmed metadata.description, or null */
  getDescription(useCase) {
    const description = useCase.metadata?.description;
    if (!description) return null;
    return typeof description === 'string' ? description.trim() : String(description).trim();
  },

  /** @returns {?string} the first non-blank line of the description, or null */
  getDescriptionSummary(useCase) {
    const description = this.getDescription(useCase);
    if (!description) return null;
    const firstLine = description
      .split('\n')
      .map(line => line.trim())
      .find(Boolean);
    return firstLine || null;
  },
};
