import { describe, expect, it } from 'vitest';

describe('hanging suite', () => {
  it('waits far longer than the signal test tolerates', async () => {
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    expect(true).toBe(true);
  });
});
