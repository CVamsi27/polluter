import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface Fingerprint {
  node: string;
  vitest: string;
  os: string;
  arch: string;
  timezone: string;
  packageManager?: string;
  configFile?: string;
  configHash?: string;
  lockfile?: string;
  lockfileHash?: string;
  gitRevision?: string;
  gitDirty?: boolean;
  testFilesHash: string;
  testFileCount: number;
  isolateOverride?: false;
}

const LOCKFILES: [string, string][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function hashFileList(files: readonly string[]): string {
  return sha256([...files].sort().join('\n')).slice(0, 16);
}

function findUp(start: string, names: string[]): string | undefined {
  let dir = start;
  for (;;) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function git(root: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString().trim();
  } catch {
    return undefined;
  }
}

export function computeFingerprint(input: {
  root: string;
  vitestVersion: string;
  configFile?: string;
  files: readonly string[];
  isolateOverride?: false;
}): Fingerprint {
  const { root } = input;
  const fp: Fingerprint = {
    node: process.version,
    vitest: input.vitestVersion,
    os: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'unknown',
    testFilesHash: hashFileList(input.files),
    testFileCount: input.files.length,
    ...(input.isolateOverride === false ? { isolateOverride: false } : {}),
  };

  if (input.configFile && existsSync(input.configFile)) {
    fp.configFile = path.relative(root, input.configFile).split(path.sep).join('/');
    fp.configHash = sha256(readFileSync(input.configFile)).slice(0, 16);
  }

  const lock = findUp(root, LOCKFILES.map(([n]) => n));
  if (lock) {
    fp.lockfile = path.relative(root, lock).split(path.sep).join('/');
    fp.lockfileHash = sha256(readFileSync(lock)).slice(0, 16);
    fp.packageManager = LOCKFILES.find(([n]) => n === path.basename(lock))?.[1];
  }
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { packageManager?: string };
    if (pkg.packageManager) fp.packageManager = pkg.packageManager;
  } catch {
    // no package.json
  }

  const rev = git(root, ['rev-parse', 'HEAD']);
  if (rev) {
    fp.gitRevision = rev;
    const status = git(root, ['status', '--porcelain', '--untracked-files=no']);
    fp.gitDirty = status !== undefined && status.length > 0;
  }
  return fp;
}

export interface FingerprintDifference {
  field: keyof Fingerprint;
  recorded: unknown;
  current: unknown;
  severity: 'major' | 'minor';
}

const MINOR: (keyof Fingerprint)[] = ['os', 'gitDirty', 'configFile', 'lockfile'];

export function compareFingerprints(recorded: Fingerprint, current: Fingerprint): FingerprintDifference[] {
  const out: FingerprintDifference[] = [];
  const keys = new Set([...Object.keys(recorded), ...Object.keys(current)]) as Set<keyof Fingerprint>;
  for (const field of keys) {
    if (field === 'testFileCount') continue; // covered by testFilesHash
    const a = recorded[field];
    const b = current[field];
    if (a !== b) out.push({ field, recorded: a, current: b, severity: MINOR.includes(field) ? 'minor' : 'major' });
  }
  return out;
}
