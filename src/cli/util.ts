import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
    return pkg.version;
  } catch {
    return '0.0.0';
  }
})();

export class UsageError extends Error {}

export function parseIntOption(name: string, value: string | undefined, fallback: number, min = 0): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new UsageError(`--${name} must be an integer ≥ ${min} (got "${value}").`);
  return n;
}

export function parseNumberOption(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--${name} must be a positive number (got "${value}").`);
  return n;
}

/** Normalise a user-supplied test path to a project-relative POSIX path. */
export function normaliseTestPath(root: string, value: string): string {
  const absolute = path.isAbsolute(value) ? value : path.resolve(root, value);
  return path.relative(root, absolute).split(path.sep).join('/');
}

/**
 * Read an order file: one test file per line, in execution order. Blank lines
 * and lines starting with # are ignored. Paths may be absolute or relative to
 * the project root.
 */
export function readOrderFile(root: string, file: string): string[] {
  const full = path.isAbsolute(file) ? file : path.resolve(root, file);
  if (!existsSync(full)) throw new UsageError(`Order file not found: ${file}`);
  const seen = new Map<string, number>();
  for (const [index, line] of readFileSync(full, 'utf8').split(/\r?\n/).entries()) {
    const value = line.trim();
    if (!value || value.startsWith('#')) continue;
    const test = normaliseTestPath(root, value);
    const first = seen.get(test);
    if (first !== undefined) {
      throw new UsageError(`Duplicate test ${test} in ${file} on lines ${first} and ${index + 1}`);
    }
    seen.set(test, index + 1);
  }
  return [...seen.keys()];
}

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (s: string) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : s);
export const color = { green: paint(32), red: paint(31), yellow: paint(33), dim: paint(2), bold: paint(1) };
