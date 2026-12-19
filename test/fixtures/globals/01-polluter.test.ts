import { describe, expect, it } from 'vitest';

describe('globals polluter', () => {
  it('leaks a global value', () => {
    (globalThis as { __polluterLeak?: string }).__polluterLeak = 'polluted';
    expect((globalThis as { __polluterLeak?: string }).__polluterLeak).toBe('polluted');
  });
});
