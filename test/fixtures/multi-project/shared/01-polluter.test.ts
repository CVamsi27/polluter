import { describe, expect, it } from 'vitest';

describe('shared polluter', () => {
  it('leaks global', () => {
    (globalThis as { __multiLeak?: string }).__multiLeak = 'dirty';
    expect((globalThis as { __multiLeak?: string }).__multiLeak).toBe('dirty');
  });
});
