import { describe, expect, it } from 'vitest';

describe('isolated globals polluter', () => {
  it('sets a global value', () => {
    (globalThis as { __isolatedPolluterLeak?: string }).__isolatedPolluterLeak = 'polluted';
    expect((globalThis as { __isolatedPolluterLeak?: string }).__isolatedPolluterLeak).toBe('polluted');
  });
});
