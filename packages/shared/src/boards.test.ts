import { describe, expect, it } from 'vitest';
import {
  apiErrorSchema,
  BOARD_NAME_INPUT_MAX_LENGTH,
  createBoardRequestSchema,
  createBoardResponseSchema,
} from './boards';

describe('createBoardRequestSchema', () => {
  it('accepts a name', () => {
    expect(createBoardRequestSchema.parse({ name: 'Design Sync' })).toEqual({
      name: 'Design Sync',
    });
  });

  it.each([
    ['a missing name', {}],
    ['a non-string name', { name: 42 }],
    ['unknown keys', { name: 'x', id: 'y' }],
    ['an oversized name', { name: 'a'.repeat(BOARD_NAME_INPUT_MAX_LENGTH + 1) }],
  ])('rejects %s', (_, body) => {
    expect(createBoardRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe('createBoardResponseSchema', () => {
  it('rejects extra fields such as an internal id', () => {
    const body = { slug: 'a', displayName: 'A', created: true, id: 'x' };
    expect(createBoardResponseSchema.safeParse(body).success).toBe(false);
  });
});

describe('apiErrorSchema', () => {
  it('accepts a known code and rejects an unknown one', () => {
    expect(apiErrorSchema.safeParse({ error: { code: 'not_found', message: 'x' } }).success).toBe(
      true,
    );
    expect(apiErrorSchema.safeParse({ error: { code: 'nope', message: 'x' } }).success).toBe(false);
  });
});
