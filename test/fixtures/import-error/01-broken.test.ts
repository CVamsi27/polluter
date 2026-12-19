import { describe, expect, it } from 'vitest';
// @ts-expect-error deliberate missing module to test early import failures
import { nope } from './does-not-exist';

describe('broken import', () => {
  it('fails to import', () => {
    expect(nope).toBeDefined();
  });
});
