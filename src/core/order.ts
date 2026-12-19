/**
 * Deterministic, runner-independent file orders. A polluter seed always maps
 * to the same permutation of the same sorted file list on every machine.
 */

/** mulberry32: small, fast, well-distributed 32-bit PRNG. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function canonicalOrder(files: readonly string[]): string[] {
  return [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function reverseOrder(files: readonly string[]): string[] {
  return canonicalOrder(files).reverse();
}

/** Fisher–Yates shuffle of the canonical order. */
export function seededOrder(files: readonly string[], seed: number): string[] {
  const out = canonicalOrder(files);
  const random = prng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
