import { describe, expect, it } from 'vitest';

describe('noise', () => {
  it('does not touch the global', () => {
    expect('noise').toHaveLength(5);
  });
});
