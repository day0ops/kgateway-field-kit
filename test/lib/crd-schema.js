// Validates a rendered resource against a vendored CRD's OpenAPI v3 schema the way the API server
// does under kubectl's default strict field validation: unknown fields, types, enums, required,
// pattern and size bounds. CEL rules (x-kubernetes-validations) are not evaluated.
import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'crds');

/** The enterprise-kgateway version the vendored fixtures were extracted from. */
export const CRD_FIXTURE_VERSION = '2.4.0';

function typeOf(value) {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function typeMatches(schema, value) {
  const actual = typeOf(value);
  if (schema['x-kubernetes-int-or-string']) return actual === 'integer' || actual === 'string';
  if (!schema.type) return true;
  if (schema.type === 'number') return actual === 'number' || actual === 'integer';
  if (actual === 'null') return !!schema.nullable;
  return schema.type === actual;
}

function check(value, schema, path, errors, { allowUnknown = false } = {}) {
  if (!typeMatches(schema, value)) {
    errors.push(`${path}: expected ${schema.type ?? 'int-or-string'}, got ${typeOf(value)}`);
    return;
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) {
      errors.push(`${path}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
    }
    if (schema.minLength !== undefined && value.length < schema.minLength)
      errors.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength)
      errors.push(`${path}: longer than ${schema.maxLength}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum)
      errors.push(`${path}: below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum)
      errors.push(`${path}: above maximum ${schema.maximum}`);
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems)
      errors.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      errors.push(`${path}: more than ${schema.maxItems} items`);
    if (schema.items)
      value.forEach((item, i) => check(item, schema.items, `${path}[${i}]`, errors));
  }

  if (typeOf(value) === 'object') {
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push(`${path}: missing required field '${key}'`);
    }
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${path}.${key}`;
      if (schema.properties?.[key]) check(child, schema.properties[key], childPath, errors);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        check(child, schema.additionalProperties, childPath, errors);
      } else if (
        !allowUnknown &&
        !schema['x-kubernetes-preserve-unknown-fields'] &&
        schema.additionalProperties !== true &&
        (schema.properties || schema.type === 'object')
      ) {
        errors.push(`${childPath}: unknown field`);
      }
    }
  }

  // Structural schemas only use these for value constraints (e.g. "exactly one of a/b set"),
  // never to declare fields, so branches are checked without rejecting unknown fields.
  if (
    schema.anyOf &&
    !schema.anyOf.some(branch => branchErrors(value, branch, path).length === 0)
  ) {
    errors.push(`${path}: matches none of anyOf`);
  }
  if (
    schema.oneOf &&
    schema.oneOf.filter(branch => branchErrors(value, branch, path).length === 0).length !== 1
  ) {
    errors.push(`${path}: does not match exactly one of oneOf`);
  }
  for (const branch of schema.allOf || []) {
    errors.push(...branchErrors(value, branch, path));
  }
  if (schema.not && branchErrors(value, schema.not, path).length === 0) {
    errors.push(`${path}: matches a forbidden 'not' schema`);
  }
}

function branchErrors(value, schema, path) {
  const errors = [];
  check(value, schema, path, errors, { allowUnknown: true });
  return errors;
}

/**
 * Validates `resource` against the vendored CRD schema for its kind.
 * @param {object} resource - a full Kubernetes resource object (apiVersion/kind/metadata/spec)
 * @returns {string[]} validation errors, empty when the resource is valid
 * @throws {Error} if no fixture exists for the kind, or its group/version doesn't match
 */
export function validateAgainstCrd(resource, version = CRD_FIXTURE_VERSION) {
  const file = join(FIXTURES_DIR, `enterprise-kgateway-${version}`, `${resource.kind}.json`);
  if (!existsSync(file)) throw new Error(`No CRD fixture for kind '${resource.kind}' at ${file}`);
  const crd = JSON.parse(readFileSync(file, 'utf8'));

  const [group, apiVersion] = resource.apiVersion.split('/');
  if (group !== crd.group)
    throw new Error(`${resource.kind}: apiVersion group '${group}' is not '${crd.group}'`);
  const schema = crd.versions[apiVersion];
  if (!schema) throw new Error(`${resource.kind}: CRD has no version '${apiVersion}'`);

  // metadata is ObjectMeta, validated by the API server itself rather than the CRD schema.
  const errors = [];
  for (const key of Object.keys(resource)) {
    if (!['apiVersion', 'kind', 'metadata', 'spec'].includes(key))
      errors.push(`${resource.kind}.${key}: unknown field`);
  }
  if (resource.spec !== undefined)
    check(resource.spec, schema.properties.spec, `${resource.kind}.spec`, errors);
  return errors;
}
