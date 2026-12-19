import { describe, expect, it } from 'vitest';

describe('noise', () => {
  it('does not care about the shared config', () => {
    expect('noise').toHaveLength(5);
  });
});
