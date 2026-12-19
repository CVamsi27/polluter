import { describe, expect, it } from 'vitest';

describe('reverse victim', () => {
  it('expects a clean global', () => {
    expect((globalThis as { __polluterReverseLeak?: string }).__polluterReverseLeak).toBeUndefined();
  });
});
