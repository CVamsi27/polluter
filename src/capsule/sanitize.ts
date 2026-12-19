import os from 'node:os';
import type { ExperimentRecord } from '../core/investigate.js';
import type { Manifest } from './capsule.js';

export interface SanitizeOptions {
  root: string;
  includeErrors: boolean;
  home?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replace the project root and home directory in free text. */
export function redactPaths(text: string, root: string, home = os.homedir()): string {
  let out = text;
  const variants = (p: string) => [...new Set([p, p.split('\\').join('/'), `file://${p}`])].sort((a, b) => b.length - a.length);
  for (const v of variants(root)) if (v.length > 1) out = out.replace(new RegExp(escapeRegExp(v), 'g'), '<root>');
  if (home && home.length > 1) for (const v of variants(home)) out = out.replace(new RegExp(escapeRegExp(v), 'g'), '~');
  return out;
}

/** Recursively redact every string value in plain JSON-like data. */
function redactValue<T>(value: T, redact: (s: string) => string): T {
  if (typeof value === 'string') return redact(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, redact)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[redact(key)] = redactValue(item, redact);
    }
    return out as T;
  }
  return value;
}

function redactionList(o: SanitizeOptions): string[] {
  return [
    'Absolute project paths replaced with <root>; home directory paths replaced with ~.',
    'Raw runner logs are not included.',
    o.includeErrors
      ? 'Error messages were kept, with paths redacted.'
      : 'Error messages were removed (re-export with --include-errors to keep them path-redacted).',
    'Environment variable values were never recorded.',
  ];
}

export function sanitizeManifest(manifest: Manifest, o: SanitizeOptions): Manifest {
  const redact = (s: string) => redactPaths(s, o.root, o.home);
  const copy = redactValue(JSON.parse(JSON.stringify(manifest)) as Manifest, redact);
  copy.root = '<root>';
  copy.redactions = redactionList(o);
  // Operational failures can copy arbitrary runner output into the summary.
  if (copy.status === 'error' && !o.includeErrors) {
    copy.message = 'Investigation failed. Error details were removed from this export.';
  }
  return copy;
}

export function sanitizeJournal(records: readonly ExperimentRecord[], o: SanitizeOptions): ExperimentRecord[] {
  const redact = (s: string) => redactPaths(s, o.root, o.home);
  return records.map((record) => {
    const copy = redactValue(JSON.parse(JSON.stringify(record)) as ExperimentRecord, redact);
    copy.runs = copy.runs.map((run) => {
      const { logFile, message, victimErrors, ...rest } = run;
      void logFile;
      return {
        ...rest,
        ...(o.includeErrors && message !== undefined ? { message: redact(message) } : {}),
        ...(o.includeErrors && victimErrors
          ? { victimErrors: victimErrors.map((e) => ({ test: e.test, message: redact(e.message) })) }
          : {}),
      };
    });
    return copy;
  });
}
