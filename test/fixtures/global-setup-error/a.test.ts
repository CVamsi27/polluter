import { describe, expect, it } from 'vitest';

describe('unreachable test', () => {
  it('never runs', () => {
    expect(true).toBe(true);
  });
});
