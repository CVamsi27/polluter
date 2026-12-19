import { describe, expect, it } from 'vitest';

describe('global leak victim', () => {
  it('expects a clean global', () => {
    expect((globalThis as { __polluterLeak?: string }).__polluterLeak).toBeUndefined();
  });
});
