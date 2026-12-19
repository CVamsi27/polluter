import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import type { Manifest } from '../../src/capsule/capsule.js';

export const projectRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const cliPath = path.join(projectRoot, 'dist', 'cli', 'main.js');
const fixturesDir = path.join(projectRoot, 'test', 'fixtures');
const nodeModules = path.join(projectRoot, 'node_modules');

export interface Workspace {
  root: string;
  cleanup: () => void;
}

/** Copy a fixture into a fresh temp directory and make the root Vitest resolvable. */
export function createWorkspace(fixture: string): Workspace {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), `polluter-${fixture}-`)));
  const root = path.join(base, 'project');
  cpSync(path.join(fixturesDir, fixture), root, { recursive: true });
  symlinkSync(nodeModules, path.join(root, 'node_modules'), 'dir');
  return {
    root,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

export interface CliResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export function runCli(args: string[], options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): CliResult {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 180_000,
    env: { ...process.env, ...options.env },
  });
  if (result.error) throw result.error;
  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr };
}

export function expectCli(result: CliResult, status: number): void {
  if (result.status !== status) {
    throw new Error(
      `Expected exit ${status} but got ${String(result.status)} (signal ${String(result.signal)}).\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
    );
  }
}

export function readLatest(root: string): Manifest {
  const id = readFileSync(path.join(root, '.polluter', 'latest'), 'utf8').trim();
  return JSON.parse(readFileSync(path.join(root, '.polluter', 'investigations', id, 'manifest.json'), 'utf8')) as Manifest;
}

export function capsuleDir(root: string, id: string): string {
  return path.join(root, '.polluter', 'investigations', id);
}

/** Hash every project file except node_modules and .polluter. */
export function snapshotProject(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === '.polluter') continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  walk(root);
  return out;
}

export function expectMinimized(manifest: Manifest, sequence: string[]): void {
  expect(manifest.status, manifest.message).toBe('minimized');
  expect(manifest.sequence).toEqual(sequence);
  expect(manifest.result?.victim).toBe(sequence[sequence.length - 1]);
  expect(manifest.result?.minimal).toEqual(sequence.slice(0, -1));
  expect(manifest.result?.verification?.minimal).toBe('expected-failure');
  expect(manifest.result?.verification?.victimAlone).toBe('pass');
  expect(existsSync(path.join(capsuleDir(manifest.root, manifest.id), 'report.html'))).toBe(true);
  expect(existsSync(path.join(capsuleDir(manifest.root, manifest.id), 'journal.jsonl'))).toBe(true);
  const report = readFileSync(path.join(capsuleDir(manifest.root, manifest.id), 'report.html'), 'utf8');
  expect(report).toContain('Minimal reproduction');
  for (const file of sequence) expect(report).toContain(`<code>${file}</code>`);
  expect(manifest.stats.experiments).toBeGreaterThan(0);
  expect(manifest.stats.runs).toBeGreaterThan(0);
  expect(statSync(path.join(capsuleDir(manifest.root, manifest.id), 'logs')).isDirectory()).toBe(true);
}
