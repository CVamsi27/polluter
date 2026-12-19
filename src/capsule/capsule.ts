import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CandidateResult, ExperimentRecord, ExperimentStore, InvestigationResult } from '../core/investigate.js';
import type { Outcome } from '../core/types.js';
import type { Fingerprint } from './fingerprint.js';

/** Re-exported so the report layer depends only on capsule types. */
export type { ExperimentRecord };

export const SCHEMA_VERSION = 1;
export const STATE_DIR = '.polluter';

export interface Manifest {
  schemaVersion: typeof SCHEMA_VERSION;
  tool: { name: 'polluter'; version: string };
  id: string;
  createdAt: string;
  updatedAt: string;
  status: Outcome | 'running';
  message: string;
  /** Absolute project root (private; removed from sanitised exports). */
  root: string;
  argv: string[];
  options: {
    config?: string;
    project?: string[];
    include?: string[];
    exclude?: string[];
    isolate?: false;
    confirm: number;
    probeRuns: number;
    maxRuns: number;
    maxTimeMs?: number;
    timeoutMs: number;
    victim?: string;
    testNames?: string[];
    order?: { source: 'explicit'; file?: string } | { source: 'seed'; seed: number } | { source: 'reverse' };
    discover: boolean;
    discoverSeeds: number;
    discoverStartSeed: number;
    maxCandidates: number;
  };
  suite: {
    vitestVersion: string;
    configFile?: string;
    projects: { name: string; isolate?: boolean; pool?: string; groupOrder?: number }[];
    fileCount: number;
  };
  result?: Omit<InvestigationResult, 'outcome' | 'message' | 'candidates'> & { candidates: CandidateResult[] };
  /** The minimal reproduction, polluters followed by the victim. */
  sequence?: string[];
  replay?: string;
  warnings: string[];
  fingerprint: Fingerprint;
  stats: { experiments: number; runs: number; durationMs: number };
  /** Present only in sanitised exports. */
  redactions?: string[];
}

export function stateDir(root: string): string {
  return path.join(root, STATE_DIR);
}

export function newInvestigationId(date = new Date()): string {
  const stamp = date.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const rand = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${rand}`;
}

export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

export class Capsule implements ExperimentStore {
  readonly journalPath: string;
  readonly manifestPath: string;
  readonly logDir: string;
  readonly reportPath: string;
  private readonly records: ExperimentRecord[] = [];
  private readonly byKey = new Map<string, ExperimentRecord>();
  private counter = 0;

  constructor(readonly dir: string) {
    this.journalPath = path.join(dir, 'journal.jsonl');
    this.manifestPath = path.join(dir, 'manifest.json');
    this.logDir = path.join(dir, 'logs');
    this.reportPath = path.join(dir, 'report.html');
    mkdirSync(dir, { recursive: true });
    mkdirSync(this.logDir, { recursive: true });
    for (const record of readJournal(this.journalPath)) this.index(record);
  }

  static create(root: string, id: string): Capsule {
    const capsule = new Capsule(path.join(stateDir(root), 'investigations', id));
    writeFileSync(path.join(stateDir(root), '.gitignore'), '*\n');
    return capsule;
  }

  private index(record: ExperimentRecord): void {
    this.records.push(record);
    // Operational failures remain evidence but must be retried on resume.
    const reusable = record.runs.length > 0 && record.runs.every(run =>
      run.kind === 'completed' && !run.unhandledErrors && run.verdict !== 'runner-error' && run.verdict !== 'timeout');
    if (reusable && !this.byKey.has(record.key)) this.byKey.set(record.key, record);
    const n = Number.parseInt(record.id.replace(/^e/, '').split('-')[0] ?? '0', 10);
    if (Number.isFinite(n)) this.counter = Math.max(this.counter, n);
  }

  get experiments(): readonly ExperimentRecord[] {
    return this.records;
  }

  find(key: string): ExperimentRecord | undefined {
    return this.byKey.get(key);
  }

  nextId(): string {
    this.counter++;
    return `e${String(this.counter).padStart(4, '0')}`;
  }

  append(record: ExperimentRecord): void {
    appendFileSync(this.journalPath, `${JSON.stringify(record)}\n`);
    this.index(record);
  }

  readManifest(): Manifest {
    return JSON.parse(readFileSync(this.manifestPath, 'utf8')) as Manifest;
  }

  writeManifest(manifest: Manifest): void {
    writeJsonAtomic(this.manifestPath, manifest);
  }

  hasManifest(): boolean {
    return existsSync(this.manifestPath);
  }
}

export function readJournal(file: string): ExperimentRecord[] {
  if (!existsSync(file)) return [];
  const out: ExperimentRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as ExperimentRecord);
    } catch {
      // A torn final line (crash mid-write) is ignored; earlier lines stay valid.
    }
  }
  return out;
}

export function setLatest(root: string, id: string): void {
  mkdirSync(stateDir(root), { recursive: true });
  writeFileSync(path.join(stateDir(root), 'latest'), `${id}\n`);
}

/**
 * Resolve a capsule reference: a capsule directory, `.polluter/latest`,
 * `latest`, or a bare investigation id.
 */
export function resolveCapsuleDir(root: string, ref: string | undefined): string {
  const value = ref ?? 'latest';
  const direct = path.resolve(root, value);
  if (existsSync(path.join(direct, 'manifest.json'))) return direct;

  const isLatest = value === 'latest' || path.basename(value) === 'latest';
  if (isLatest) {
    const latestFile = path.basename(value) === 'latest' && value !== 'latest' ? direct : path.join(stateDir(root), 'latest');
    if (!existsSync(latestFile)) throw new Error(`No investigations yet (${latestFile} not found). Run "polluter investigate" first.`);
    const id = readFileSync(latestFile, 'utf8').trim();
    const latestDir = path.join(path.dirname(latestFile), 'investigations', id);
    if (existsSync(path.join(latestDir, 'manifest.json'))) return latestDir;
    throw new Error(`Investigation not found: ${id} (from ${latestFile})`);
  }
  const byId = path.join(stateDir(root), 'investigations', value);
  if (existsSync(path.join(byId, 'manifest.json'))) return byId;
  throw new Error(`Investigation not found: ${value}`);
}
