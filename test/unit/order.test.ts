import { describe, expect, it } from 'vitest';
import { canonicalOrder, prng, reverseOrder, seededOrder } from '../../src/core/order.js';

describe('canonicalOrder / reverseOrder', () => {
  it('sorts lexicographically without mutating the input', () => {
    const input = ['src/z.test.ts', 'src/a.test.ts', 'src/m.test.ts'];
    expect(canonicalOrder(input)).toEqual(['src/a.test.ts', 'src/m.test.ts', 'src/z.test.ts']);
    expect(input).toEqual(['src/z.test.ts', 'src/a.test.ts', 'src/m.test.ts']);
  });

  it('reverses canonical order deterministically regardless of input order', () => {
    const a = ['src/m.test.ts', 'src/a.test.ts', 'src/z.test.ts'];
    const b = ['src/a.test.ts', 'src/z.test.ts', 'src/m.test.ts'];
    expect(reverseOrder(a)).toEqual(['src/z.test.ts', 'src/m.test.ts', 'src/a.test.ts']);
    expect(reverseOrder(b)).toEqual(reverseOrder(a));
    expect(a).toEqual(['src/m.test.ts', 'src/a.test.ts', 'src/z.test.ts']);
  });
});

describe('seededOrder', () => {
  const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];

  it('is a permutation of the canonical list', () => {
    for (let seed = 0; seed < 50; seed++) {
      const order = seededOrder(files, seed);
      expect([...order].sort()).toEqual([...files].sort());
    }
  });

  it('is deterministic for the same seed and independent of input order', () => {
    const reversed = [...files].reverse();
    for (let seed = 0; seed < 20; seed++) {
      expect(seededOrder(files, seed)).toEqual(seededOrder(files, seed));
      expect(seededOrder(reversed, seed)).toEqual(seededOrder(files, seed));
    }
  });

  it('produces different orders for different seeds', () => {
    const orders = new Set(Array.from({ length: 20 }, (_, i) => seededOrder(files, i + 1).join(',')));
    expect(orders.size).toBeGreaterThan(10);
  });

  it('normalises negative and large seeds through uint32', () => {
    expect(seededOrder(files, -1)).toEqual(seededOrder(files, 0xffffffff));
    expect(seededOrder(files, 2 ** 32 + 5)).toEqual(seededOrder(files, 5));
  });

  it('handles empty and single-file suites', () => {
    expect(seededOrder([], 1)).toEqual([]);
    expect(seededOrder(['only'], 1)).toEqual(['only']);
  });
});

describe('prng', () => {
  it('returns values in [0, 1)', () => {
    const rand = prng(42);
    for (let i = 0; i < 1000; i++) {
      const v = rand();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});
