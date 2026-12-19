import { describe, expect, it } from 'vitest';

describe('isolated globals victim', () => {
  it('expects a clean global', () => {
    expect((globalThis as { __isolatedPolluterLeak?: string }).__isolatedPolluterLeak).toBeUndefined();
  });
});
