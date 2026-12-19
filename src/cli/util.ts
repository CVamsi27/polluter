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

/** Literal project-relative file or directory selectors, preserving suite order. */
export function selectFiles(files: string[], include: string[] = [], exclude: string[] = []): string[] {
  let current = files;
  if (include.length) {
    const selected = new Set<string>();
    for (const scope of include) {
      const matches = current.filter(file => scope === '.' || file === scope || file.startsWith(scope + '/'));
      if (!matches.length) throw new UsageError(`No Vitest files matched --include ${scope}.`);
      for (const file of matches) selected.add(file);
    }
    current = current.filter(file => selected.has(file));
  }
  if (exclude.length) {
    const excluded = new Set<string>();
    for (const scope of exclude) {
      const matches = current.filter(file => scope === '.' || file === scope || file.startsWith(scope + '/'));
      if (!matches.length) throw new UsageError(`No Vitest files matched --exclude ${scope}.`);
      for (const file of matches) excluded.add(file);
    }
    current = current.filter(file => !excluded.has(file));
    if (!current.length) throw new UsageError('All Vitest test files were excluded by --exclude.');
  }
  return current;
}

/**
 * Read an order file: one test file per line, in execution order. Blank lines
 * and lines starting with # are ignored. Paths may be absolute or relative to
 * the project root.
 */
export function readOrderFile(root: string, file: string): string[] {
  const full = path.isAbsolute(file) ? file : path.resolve(root, file);
  if (!existsSync(full)) throw new UsageError(`Order file not found: ${file}`);
  return readFileSync(full, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => normaliseTestPath(root, l));
}

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (s: string) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : s);
export const color = { green: paint(32), red: paint(31), yellow: paint(33), dim: paint(2), bold: paint(1) };
