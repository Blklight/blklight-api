import { describe, it, expect } from 'vitest';
import { projectSheetSchema } from '../../src/features/documents/documents.zod';

describe('projectSheetSchema', () => {
  it('accepts a full sheet', () => {
    const sheet = {
      role: 'Design e desenvolvimento',
      year: '2018 – 2026',
      client: 'Próprio',
      tools: ['Next.js', 'React'],
      status: 'inProgress',
      links: [{ label: 'Site', url: 'https://blklight.dev' }],
    };
    expect(projectSheetSchema.parse(sheet)).toEqual(sheet);
  });

  it('accepts an empty sheet', () => {
    expect(projectSheetSchema.parse({})).toEqual({});
  });

  it('refuses unknown fields, an unknown status and non-http links', () => {
    expect(projectSheetSchema.safeParse({ owner: 'x' }).success).toBe(false);
    expect(projectSheetSchema.safeParse({ status: 'archived' }).success).toBe(false);
    expect(projectSheetSchema.safeParse({ links: [{ label: 'x', url: 'javascript:alert(1)' }] }).success).toBe(false);
  });

  it('caps the lists', () => {
    expect(projectSheetSchema.safeParse({ tools: Array.from({ length: 13 }, (_, i) => `t${i}`) }).success).toBe(false);
    expect(projectSheetSchema.safeParse({ links: Array.from({ length: 7 }, (_, i) => ({ label: `l${i}`, url: `https://x.dev/${i}` })) }).success).toBe(false);
  });
});
