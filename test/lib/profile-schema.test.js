import { test, expect, describe } from 'bun:test';
import { ProfileSchema } from '../../src/lib/profile-schema.js';

function baseProfile(spec = {}, overrides = {}) {
  return {
    apiVersion: 'kgateway.demo/v1',
    kind: 'Profile',
    metadata: { name: 'test-profile', description: 'A test profile.\nSecond line.' },
    spec,
    ...overrides,
  };
}

describe('ProfileSchema.validate', () => {
  test('a well-formed profile is valid', () => {
    const { valid, errors } = ProfileSchema.validate(baseProfile({ environment: 'aws-dev' }));
    expect(valid).toBe(true);
    expect(errors).toEqual([]);
  });

  test('wrong kind is invalid', () => {
    const { valid, errors } = ProfileSchema.validate(baseProfile({}, { kind: 'Wrong' }));
    expect(valid).toBe(false);
    expect(errors.some(e => e.includes('Invalid kind'))).toBe(true);
  });

  test('missing metadata.name is invalid', () => {
    const doc = baseProfile({});
    delete doc.metadata.name;
    const { valid, errors } = ProfileSchema.validate(doc);
    expect(valid).toBe(false);
    expect(errors.some(e => e.includes('metadata.name'))).toBe(true);
  });
});

describe('ProfileSchema.normalize', () => {
  test('returns spec when the document is valid', () => {
    const normalized = ProfileSchema.normalize(baseProfile({ environment: 'aws-dev' }));
    expect(normalized.environment).toBe('aws-dev');
  });

  test('throws when the document is invalid', () => {
    expect(() => ProfileSchema.normalize(baseProfile({}, { kind: 'Wrong' }))).toThrow();
  });
});

describe('ProfileSchema description helpers', () => {
  test('getDescription trims whitespace', () => {
    expect(ProfileSchema.getDescription(baseProfile({}))).toBe('A test profile.\nSecond line.');
  });

  test('getDescriptionSummary returns only the first non-empty line', () => {
    expect(ProfileSchema.getDescriptionSummary(baseProfile({}))).toBe('A test profile.');
  });

  test('getDescription returns null when absent', () => {
    const doc = baseProfile({});
    delete doc.metadata.description;
    expect(ProfileSchema.getDescription(doc)).toBe(null);
  });
});
