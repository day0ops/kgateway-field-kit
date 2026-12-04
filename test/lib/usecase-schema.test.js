import { test, expect, describe } from 'bun:test';
import { UseCaseSchema } from '../../src/lib/usecase-schema.js';

function baseUseCase(spec = {}, overrides = {}) {
  return {
    apiVersion: 'kgateway.demo/v1',
    kind: 'UseCase',
    metadata: { name: 'test-usecase', description: 'A test use case.\nSecond line.' },
    spec,
    ...overrides,
  };
}

describe('UseCaseSchema.validate', () => {
  test('a well-formed use case is valid', () => {
    const { valid, errors } = UseCaseSchema.validate(baseUseCase({ features: [] }));
    expect(valid).toBe(true);
    expect(errors).toEqual([]);
  });

  test('wrong kind is invalid', () => {
    const { valid, errors } = UseCaseSchema.validate(baseUseCase({}, { kind: 'Wrong' }));
    expect(valid).toBe(false);
    expect(errors.some(e => e.includes('Invalid kind'))).toBe(true);
  });

  test('missing metadata.name is invalid', () => {
    const doc = baseUseCase({});
    delete doc.metadata.name;
    const { valid, errors } = UseCaseSchema.validate(doc);
    expect(valid).toBe(false);
    expect(errors.some(e => e.includes('metadata.name'))).toBe(true);
  });
});

describe('UseCaseSchema.normalize', () => {
  test('returns spec when the document is valid', () => {
    const normalized = UseCaseSchema.normalize(baseUseCase({ features: [{ name: 'skygate' }] }));
    expect(normalized.features).toEqual([{ name: 'skygate' }]);
  });

  test('throws when the document is invalid', () => {
    expect(() => UseCaseSchema.normalize(baseUseCase({}, { kind: 'Wrong' }))).toThrow();
  });
});

describe('UseCaseSchema description helpers', () => {
  test('getDescription trims whitespace', () => {
    expect(UseCaseSchema.getDescription(baseUseCase({}))).toBe('A test use case.\nSecond line.');
  });

  test('getDescriptionSummary returns only the first non-empty line', () => {
    expect(UseCaseSchema.getDescriptionSummary(baseUseCase({}))).toBe('A test use case.');
  });

  test('getDescription returns null when absent', () => {
    const doc = baseUseCase({});
    delete doc.metadata.description;
    expect(UseCaseSchema.getDescription(doc)).toBe(null);
  });
});
