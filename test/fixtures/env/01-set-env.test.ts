import { describe, expect, it } from 'vitest';

describe('env polluter', () => {
  it('leaks an environment variable', () => {
    process.env.POLLUTER_FIXTURE_LEAK = 'polluted';
    expect(process.env.POLLUTER_FIXTURE_LEAK).toBe('polluted');
  });
});
