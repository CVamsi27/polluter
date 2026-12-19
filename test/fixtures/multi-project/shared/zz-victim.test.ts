import { describe, expect, it } from 'vitest';

describe('shared victim', () => {
  it('expects clean global', () => {
    expect((globalThis as { __multiLeak?: string }).__multiLeak).toBeUndefined();
  });
});
