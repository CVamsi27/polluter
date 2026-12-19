import { describe, expect, it } from 'vitest';

describe('reverse polluter', () => {
  it('leaks a global value', () => {
    (globalThis as { __polluterReverseLeak?: string }).__polluterReverseLeak = 'polluted';
    expect((globalThis as { __polluterReverseLeak?: string }).__polluterReverseLeak).toBe('polluted');
  });
});
