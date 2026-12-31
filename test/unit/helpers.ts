import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  CandidateResult,
  ExperimentRecord,
  ExperimentStore,
  InvestigationResult,
} from '../../src/core/investigate.js';
import type { ModuleOutcome, RunObservation } from '../../src/core/types.js';
import type { Manifest } from '../../src/capsule/capsule.js';

export class MemoryStore implements ExperimentStore {
  readonly records: ExperimentRecord[] = [];
  private readonly byKey = new Map<string, ExperimentRecord>();
  private counter = 0;

  find(key: string): ExperimentRecord | undefined {
    return this.byKey.get(key);
  }

  append(record: ExperimentRecord): void {
    this.records.push(record);
    // First observation wins, like Capsule.
    if (!this.byKey.has(record.key)) this.byKey.set(record.key, record);
    const n = Number.parseInt(record.id.replace(/^e/, '').split('-')[0] ?? '0', 10);
    if (Number.isFinite(n)) this.counter = Math.max(this.counter, n);
  }

  nextId(): string {
    this.counter++;
    return `e${String(this.counter).padStart(4, '0')}`;
  }
}

export function moduleFixture(
  file: string,
  tests: { name: string; state?: 'passed' | 'failed' | 'skipped' | 'pending'; errors?: string[] }[],
  extra: Partial<ModuleOutcome> = {},
): ModuleOutcome {
  const normalised = tests.map((t) => ({
    name: t.name,
    state: t.state ?? 'passed',
    errors: t.errors ?? [],
  }));
  const anyFailed = normalised.some((t) => t.state === 'failed');
  const state: ModuleOutcome['state'] = extra.state ?? (anyFailed ? 'failed' : 'passed');
  return {
    file,
    state,
    tests: normalised,
    moduleErrors: extra.moduleErrors ?? [],
    ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
  };
}

/** Build a completed run from a map of file -> failing test names. */
export function completed(
  sequence: readonly string[],
  failures: Record<string, string[]> = {},
  options: { actualOrder?: string[]; moduleErrors?: Record<string, string[]>; unhandled?: string[]; durationMs?: number } = {},
): RunObservation {
  const modules: ModuleOutcome[] = sequence.map((file) => {
    const errs = options.moduleErrors?.[file];
    if (errs && errs.length > 0) {
      return moduleFixture(file, [], { state: 'failed', moduleErrors: errs });
    }
    const tests = failures[file] ?? [];
    if (tests.length > 0) {
      return moduleFixture(
        file,
        tests.map((name) => ({ name, state: 'failed' as const, errors: [`boom in ${file} > ${name}`] })),
      );
    }
    return moduleFixture(file, [{ name: `${file} passes`, state: 'passed' }]);
  });
  return {
    kind: 'completed',
    requestedOrder: [...sequence],
    actualOrder: options.actualOrder ?? [...sequence],
    modules,
    unhandledErrors: options.unhandled ?? [],
    durationMs: options.durationMs ?? 10,
  };
}

export function tempDir(prefix = 'polluter-test-'): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function makeManifest(overrides: Partial<Manifest> = {}): Manifest {
  const now = '2026-12-19T00:00:00.000Z';
  const base: Manifest = {
    schemaVersion: 1,
    tool: { name: 'polluter', version: '0.1.0' },
    id: '20261219-000000-abcd',
    createdAt: now,
    updatedAt: now,
    status: 'minimized',
    message: 'src/z.test.ts fails after 1 polluter file(s): src/a.test.ts.',
    root: '/tmp/private-project',
    argv: ['investigate'],
    options: {
      confirm: 3,
      probeRuns: 1,
      maxRuns: 100,
      timeoutMs: 30_000,
      discover: false,
      discoverSeeds: 5,
      discoverStartSeed: 1,
      maxCandidates: 10,
    },
    suite: {
      vitestVersion: '5.1.2',
      configFile: '/tmp/private-project/vitest.config.ts',
      projects: [{ name: '', isolate: false, pool: 'forks' }],
      fileCount: 3,
    },
    result: {
      orderSource: 'baseline',
      order: ['src/a.test.ts', 'src/m.test.ts', 'src/z.test.ts'],
      victim: 'src/z.test.ts',
      target: ['leaks'],
      prefixLength: 2,
      minimal: ['src/a.test.ts'],
      verification: {
        minimal: 'expected-failure',
        victimAlone: 'pass',
        removals: [{ file: 'src/a.test.ts', verdict: 'pass' }],
      },
      candidates: [{ file: 'src/z.test.ts', result: 'selected' }],
      runs: 9,
      experiments: 6,
    },
    sequence: ['src/a.test.ts', 'src/z.test.ts'],
    replay: 'npx polluter replay .polluter/investigations/20261219-000000-abcd',
    warnings: [],
    fingerprint: {
      node: 'v22.0.0',
      vitest: '5.1.2',
      os: 'darwin 25.0.0',
      arch: 'arm64',
      timezone: 'UTC',
      testFilesHash: 'abc123',
      testFileCount: 3,
    },
    stats: { experiments: 6, runs: 9, durationMs: 1234 },
  };
  return { ...base, ...overrides };
}

export function makeJournal(): ExperimentRecord[] {
  return [
    {
      id: 'e0001',
      kind: 'baseline',
      key: JSON.stringify(['baseline', ['src/a.test.ts', 'src/m.test.ts', 'src/z.test.ts']]),
      startedAt: '2026-12-19T00:00:00.000Z',
      sequence: ['src/a.test.ts', 'src/m.test.ts', 'src/z.test.ts'],
      failures: { 'src/z.test.ts': ['leaks'] },
      runs: [
        {
          kind: 'completed',
          durationMs: 120,
          failures: { 'src/z.test.ts': ['leaks'] },
          logFile: '/tmp/private-project/.polluter/investigations/x/logs/e0001.log',
        },
      ],
    },
    {
      id: 'e0002',
      kind: 'probe',
      key: JSON.stringify(['probe', ['src/a.test.ts', 'src/z.test.ts'], ['leaks'], 1]),
      startedAt: '2026-12-19T00:00:01.000Z',
      sequence: ['src/a.test.ts', 'src/z.test.ts'],
      victim: 'src/z.test.ts',
      target: ['leaks'],
      verdict: 'expected-failure',
      runs: [
        {
          kind: 'completed',
          durationMs: 80,
          verdict: 'expected-failure',
          victimFailing: ['leaks'],
          victimErrors: [{ test: 'leaks', message: 'Error at /tmp/private-project/src/z.test.ts:3 <script>alert(1)</script>' }],
          logFile: '/tmp/private-project/.polluter/investigations/x/logs/e0002.log',
        },
      ],
    },
  ];
}

export function resultSummary(result: InvestigationResult): string {
  const candidates: CandidateResult[] = result.candidates;
  return `${result.outcome}:${candidates.map((c) => `${c.file}=${c.result}`).join(',')}`;
}
