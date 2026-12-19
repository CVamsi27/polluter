/**
 * Delta debugging (Zeller & Hildebrandt's ddmin) over an ordered list.
 * Subsets always preserve the relative order of the input.
 *
 * The oracle answers "does this subset still reproduce the failure?". Any
 * answer other than `true` (pass, unexpected failure, unstable…) counts as
 * "does not reproduce", which is the standard treatment of unresolved tests.
 *
 * The result is 1-minimal with respect to the oracle: removing any single
 * element stops the reproduction. It is not guaranteed to be globally smallest.
 */

export interface DdminProgress<T> {
  /** Smallest subset currently known to reproduce. */
  best: T[];
  granularity: number;
}

export type Oracle<T> = (subset: T[]) => Promise<boolean>;

export async function ddmin<T>(
  input: readonly T[],
  reproduces: Oracle<T>,
  onProgress?: (progress: DdminProgress<T>) => void,
): Promise<T[]> {
  let current = [...input];
  let n = 2;
  onProgress?.({ best: current, granularity: n });

  // The empty set is checked by the caller (victim alone must pass), so a
  // single remaining element is already minimal.
  while (current.length >= 2) {
    const chunks = split(current, n);
    let reduced = false;

    // 1. Reduce to a chunk.
    for (const chunk of chunks) {
      if (await reproduces(chunk)) {
        current = chunk;
        n = 2;
        reduced = true;
        break;
      }
    }

    // 2. Reduce to a complement (identical to the chunks when n == 2).
    if (!reduced && n > 2) {
      for (let i = 0; i < chunks.length; i++) {
        const complement = chunks.filter((_, j) => j !== i).flat();
        if (await reproduces(complement)) {
          current = complement;
          n = Math.max(n - 1, 2);
          reduced = true;
          break;
        }
      }
    }

    if (reduced) {
      onProgress?.({ best: current, granularity: n });
      continue;
    }

    // 3. Increase granularity.
    if (n >= current.length) break;
    n = Math.min(current.length, n * 2);
    onProgress?.({ best: current, granularity: n });
  }

  return current;
}

/** Split into `n` contiguous, nearly equal, non-empty chunks. */
export function split<T>(items: readonly T[], n: number): T[][] {
  const parts = Math.min(n, items.length);
  const out: T[][] = [];
  let start = 0;
  for (let i = 0; i < parts; i++) {
    const size = Math.floor(items.length / parts) + (i < items.length % parts ? 1 : 0);
    out.push(items.slice(start, start + size));
    start += size;
  }
  return out;
}
