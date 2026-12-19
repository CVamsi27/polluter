import { describe, expect, it } from 'vitest';

describe('ordinary failure', () => {
  it('fails on its own', () => {
    expect(2 + 2).toBe(5);
  });
});
