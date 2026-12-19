import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const marker = fileURLToPath(new URL('./.fs-marker/leak.txt', import.meta.url));

describe('filesystem victim', () => {
  it('expects no leftover file', () => {
    expect(existsSync(marker)).toBe(false);
  });
});
