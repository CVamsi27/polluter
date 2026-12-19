import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const marker = fileURLToPath(new URL('./.fs-marker/leak.txt', import.meta.url));

describe('filesystem polluter', () => {
  it('leaves a file behind', () => {
    writeFileSync(marker, 'polluted');
    expect(marker.endsWith('leak.txt')).toBe(true);
  });
});
