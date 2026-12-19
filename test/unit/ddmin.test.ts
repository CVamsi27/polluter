import { describe, expect, it } from 'vitest';
import { ddmin, split } from '../../src/core/ddmin.js';

describe('split', () => {
  it('splits into nearly equal contiguous non-empty chunks', () => {
    expect(split([1, 2, 3, 4, 5], 2)).toEqual([[1, 2, 3], [4, 5]]);
    expect(split([1, 2, 3, 4, 5], 3)).toEqual([[1, 2], [3, 4], [5]]);
    expect(split(['a'], 4)).toEqual([['a']]);
  });
});

describe('ddmin', () => {
  it('reduces to a single polluter among unrelated files', async () => {
    const input = ['n1', 'p', 'n2', 'n3', 'n4', 'n5'];
    const seen: string[][] = [];
    const result = await ddmin(input, async (subset) => {
      seen.push(subset);
      return subset.includes('p');
    });
    expect(result).toEqual(['p']);
    expect(seen.every((s) => s.length > 0)).toBe(true);
  });

  it('keeps two interacting polluters in their original order', async () => {
    const input = ['n1', 'p1', 'n2', 'p2', 'n3', 'n4'];
    const result = await ddmin(input, async (subset) => subset.includes('p1') && subset.includes('p2'));
    expect(result).toEqual(['p1', 'p2']);
  });

  it('preserves relative order across widely separated polluters', async () => {
    const input = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const result = await ddmin(input, async (subset) => subset.includes('b') && subset.includes('f'));
    expect(result).toEqual(['b', 'f']);
  });

  it('returns the whole list when it never reproduces', async () => {
    const input = ['a', 'b', 'c', 'd'];
    const result = await ddmin(input, async () => false);
    expect(result).toEqual(input);
  });

  it('reduces to one element when everything reproduces', async () => {
    const input = ['a', 'b', 'c', 'd', 'e', 'f'];
    const result = await ddmin(input, async () => true);
    expect(result).toHaveLength(1);
    expect(input).toContain(result[0]);
  });

  it('handles empty and single-element inputs without oracle calls', async () => {
    let calls = 0;
    const oracle = async (subset: string[]) => {
      calls++;
      return subset.length > 0;
    };
    expect(await ddmin([], oracle)).toEqual([]);
    expect(await ddmin(['only'], oracle)).toEqual(['only']);
    expect(calls).toBe(0);
  });

  it('returns a 1-minimal subset for arbitrary monotone predicates', async () => {
    const input = Array.from({ length: 24 }, (_, i) => i);
    const required = new Set([3, 11, 17]);
    const result = await ddmin(input, async (subset) => [...required].every((r) => subset.includes(r)));
    expect(result).toEqual([3, 11, 17]);
    // Removing any element breaks reproduction.
    for (const item of result) {
      expect([...required].every((r) => result.filter((x) => x !== item).includes(r))).toBe(false);
    }
  });

  it('reports monotonically improving best sets and final granularity', async () => {
    const progress: { size: number; granularity: number }[] = [];
    const input = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const result = await ddmin(
      input,
      async (subset) => subset.includes('c') && subset.includes('g'),
      (p) => progress.push({ size: p.best.length, granularity: p.granularity }),
    );
    expect(result).toEqual(['c', 'g']);
    expect(progress[0]?.size).toBe(8);
    for (let i = 1; i < progress.length; i++) {
      expect(progress[i]!.size).toBeLessThanOrEqual(progress[i - 1]!.size);
    }
    expect(progress.at(-1)?.size).toBe(2);
  });

  it('propagates oracle errors', async () => {
    await expect(
      ddmin(['a', 'b', 'c'], async () => {
        throw new Error('oracle exploded');
      }),
    ).rejects.toThrow('oracle exploded');
  });
});
