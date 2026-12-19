import { describe, expect, it } from 'vitest';

describe('environment victim', () => {
  it('expects a clean environment', () => {
    expect(process.env.POLLUTER_FIXTURE_LEAK).toBeUndefined();
  });
});
