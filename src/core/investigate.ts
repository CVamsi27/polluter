import { ddmin } from './ddmin.js';
import { canonicalOrder, reverseOrder, seededOrder } from './order.js';
import type { Outcome, RunObservation, SequenceRunner, Verdict } from './types.js';
import { classify, combine, failuresByFile, runProblem } from './verdict.js';

export type ExperimentKind =
  | 'baseline'
  | 'order'
  | 'discover'
  | 'victim-alone'
  | 'reproduce'
  | 'probe'
  | 'verify-minimal'
  | 'verify-removal'
  | 'replay';

export interface RunRecord {
  kind: RunObservation['kind'];
  durationMs: number;
  verdict?: Verdict;
  victimFailing?: string[];
  victimErrors?: { test: string; message: string }[];
  failures?: Record<string, string[]>;
  unhandledErrors?: number;
  message?: string;
  logFile?: string;
}

export interface ExperimentRecord {
  id: string;
  kind: ExperimentKind;
  key: string;
  startedAt: string;
  sequence: string[];
  victim?: string;
  target?: string[];
  seed?: number;
  verdict?: Verdict;
  /** Full-suite experiments: failing test names per failing file. */
  failures?: Record<string, string[]>;
  runs: RunRecord[];
}

export interface ExperimentStore {
  find(key: string): ExperimentRecord | undefined;
  append(record: ExperimentRecord): void;
  nextId(): string;
}

export interface InvestigateOptions {
  /** All test files (project-relative). */
  files: string[];
  order?: { source: 'explicit'; files: string[] } | { source: 'seed'; seed: number } | { source: 'reverse' };
  /** Skip the canonical order and search seeded orders directly. */
  discover?: boolean;
  discoverSeeds: number;
  discoverStartSeed: number;
  victim?: string;
  testNames?: string[];
  confirm: number;
  probeRuns: number;
  maxRuns: number;
  maxTimeMs?: number;
  maxCandidates: number;
}

export interface CandidateResult {
  file: string;
  result: 'ordinary-failure' | 'unstable' | 'not-reproduced' | 'first-in-order' | 'no-target' | 'selected';
  detail?: string;
}

export interface InvestigationResult {
  outcome: Outcome;
  message: string;
  orderSource?: 'baseline' | 'explicit' | 'seed' | 'reverse' | 'discover';
  seed?: number;
  order?: string[];
  baselineFailures?: Record<string, string[]>;
  victim?: string;
  target?: string[];
  prefixLength?: number;
  minimal?: string[];
  partial?: string[];
  verification?: {
    minimal: Verdict;
    victimAlone: Verdict;
    removals: { file: string; verdict: Verdict }[];
  };
  candidates: CandidateResult[];
  runs: number;
  experiments: number;
}

export interface InvestigationHooks {
  log?: (message: string) => void;
  signal?: AbortSignal;
  now?: () => number;
}

class BudgetExhausted extends Error {}
class Interrupted extends Error {}
class RunFailed extends Error {}

const MAX_ERROR_MESSAGE = 1500;

export class Investigation {
  private runs = 0;
  private experiments = 0;
  private readonly startedAt: number;
  private readonly now: () => number;
  private partial: string[] | undefined;
  private readonly candidates: CandidateResult[] = [];
  private readonly rejectedOrdinary = new Set<string>();
  private readonly rejectedUnstable = new Set<string>();
  private state: Partial<InvestigationResult> = {};

  constructor(
    private readonly runner: SequenceRunner,
    private readonly store: ExperimentStore,
    private readonly options: InvestigateOptions,
    private readonly hooks: InvestigationHooks = {},
  ) {
    this.now = hooks.now ?? Date.now;
    this.startedAt = this.now();
  }

  private log(message: string): void {
    this.hooks.log?.(message);
  }

  async run(): Promise<InvestigationResult> {
    try {
      return await this.investigate();
    } catch (e) {
      if (e instanceof RunFailed) return this.finish('error', e.message, { partial: this.partial });
      if (e instanceof BudgetExhausted) {
        return this.finish('budget-exhausted', `${e.message} The result is incomplete.`, { partial: this.partial });
      }
      if (e instanceof Interrupted) {
        return this.finish('interrupted', 'Interrupted. Completed experiments were saved; resume with --resume.', {
          partial: this.partial,
        });
      }
      throw e;
    }
  }

  private finish(outcome: Outcome, message: string, extra: Partial<InvestigationResult> = {}): InvestigationResult {
    return {
      ...this.state,
      ...extra,
      outcome,
      message,
      candidates: this.candidates,
      runs: this.runs,
      experiments: this.experiments,
    };
  }

  private async investigate(): Promise<InvestigationResult> {
    const o = this.options;
    const files = canonicalOrder(o.files);
    if (files.length === 0) return this.finish('error', 'No test files found.');
    if (o.victim && !files.includes(o.victim)) return this.finish('error', `--victim ${o.victim} is not a test file in this suite.`);

    // 1. Baseline.
    this.log(`Baseline: running ${files.length} test files in canonical order…`);
    const baseline = await this.suite('baseline', files);
    if (!baseline.ok) return this.finish('error', `Baseline run failed: ${baseline.message}`);
    this.state.baselineFailures = baseline.failures;
    const baselineFailing = new Set(Object.keys(baseline.failures));
    this.log(`Baseline: ${baselineFailing.size} failing file(s).`);

    // 2. Choose the order to investigate, then 3. pick and validate a victim.
    let order: string[];
    let failures: Record<string, string[]>;
    let chosen: Awaited<ReturnType<Investigation['chooseVictim']>> | undefined;
    if (o.order) {
      order =
        o.order.source === 'seed'
          ? seededOrder(files, o.order.seed)
          : o.order.source === 'reverse'
            ? reverseOrder(files)
            : o.order.files;
      const unknown = order.filter((f) => !files.includes(f));
      if (unknown.length > 0) return this.finish('error', `Order contains files that are not in the suite: ${unknown.join(', ')}`);
      if (new Set(order).size !== order.length) return this.finish('error', 'Order contains duplicate files.');
      this.state.orderSource = o.order.source;
      if (o.order.source === 'seed') this.state.seed = o.order.seed;
      const label =
        o.order.source === 'seed'
          ? `seed ${o.order.seed}`
          : o.order.source === 'reverse'
            ? 'reverse canonical order'
            : 'explicit order';
      this.log(`Order: ${label} (${order.length} files)…`);
      const run = await this.suite('order', order, o.order.source === 'seed' ? o.order.seed : undefined);
      if (!run.ok) return this.finish('error', `Order run failed: ${run.message}`);
      failures = run.failures;
      this.state.order = order;
      chosen = await this.chooseVictim(order, failures, baselineFailing);
    } else {
      let baselineAttempt: InvestigationResult | undefined;
      if (!o.discover && (this.hasCandidate(baseline.failures) || o.victim)) {
        this.state.orderSource = 'baseline';
        this.state.order = files;
        chosen = await this.chooseVictim(files, baseline.failures, new Set());
        if ('outcome' in chosen) {
          baselineAttempt = chosen;
          this.log(`Baseline failures are not order dependent (${chosen.outcome}); searching seeded orders…`);
          chosen = undefined;
        }
      }
      if (!chosen) {
        chosen = await this.discoverAndChoose(files, baselineFailing, baselineAttempt);
      }
    }
    if ('outcome' in chosen) return chosen;
    const { victim, target, prefix } = chosen;
    this.state.victim = victim;
    this.state.target = target;
    this.state.prefixLength = prefix.length;

    // 4. Minimise.
    this.log(`Minimising ${prefix.length} preceding file(s) for victim ${victim}…`);
    this.partial = prefix;
    const minimal = await ddmin(
      prefix,
      async (subset) => {
        const verdict = await this.victimExperiment('probe', subset, victim, target, o.probeRuns);
        return verdict === 'expected-failure';
      },
      (p) => {
        this.partial = p.best;
        this.log(`  best so far: ${p.best.length} file(s) (granularity ${p.granularity})`);
      },
    );
    this.partial = minimal;
    this.state.minimal = minimal;

    // 5. Verify.
    this.log(`Verifying ${minimal.length} polluter(s) ×${o.confirm}…`);
    const minimalVerdict = await this.victimExperiment('verify-minimal', minimal, victim, target, o.confirm);
    const removals: { file: string; verdict: Verdict }[] = [];
    if (minimalVerdict === 'expected-failure' && minimal.length > 1) {
      for (const file of minimal) {
        const without = minimal.filter((f) => f !== file);
        removals.push({ file, verdict: await this.victimExperiment('verify-removal', without, victim, target, o.confirm) });
      }
    } else if (minimal.length === 1) {
      removals.push({ file: minimal[0]!, verdict: 'pass' }); // removal == victim alone, validated ×confirm
    }
    this.state.verification = { minimal: minimalVerdict, victimAlone: 'pass', removals };

    if (minimalVerdict !== 'expected-failure') {
      return this.finish(
        'unstable',
        `The minimised sequence did not reproduce consistently (${minimalVerdict}). The failure is order dependent but also flaky; no polluter is reported.`,
      );
    }
    // Removing a polluter confirms necessity when the target no longer
    // reproduces: a clean pass, or the victim failing in an unrelated way.
    // Expected failures, instability, timeouts and runner errors confirm nothing.
    const stillFailing = removals.filter((r) => r.verdict !== 'pass' && r.verdict !== 'unexpected-failure');
    if (stillFailing.length > 0) {
      return this.finish(
        'unstable',
        `Verification could not confirm that every reported file is required (${stillFailing.map((r) => `${r.file}: ${r.verdict}`).join(', ')}).`,
      );
    }

    const names = minimal.join(' → ');
    return this.finish(
      'minimized',
      `${victim} fails after ${minimal.length} polluter file(s): ${names}. Verified ×${o.confirm}; removing any of them makes the target failure disappear.`,
    );
  }

  private hasCandidate(failures: Record<string, string[]>): boolean {
    const files = Object.keys(failures);
    return this.options.victim ? files.includes(this.options.victim) : files.length > 0;
  }

  private async discoverAndChoose(
    files: string[],
    baselineFailing: Set<string>,
    initialFallback: InvestigationResult | undefined,
  ): Promise<{ victim: string; target: string[]; prefix: string[] } | InvestigationResult> {
    const o = this.options;
    // Without --discover the baseline was already tried; only look for
    // failures that are new relative to it. With --discover, baseline
    // failures are eligible too (deprioritised when choosing a victim).
    const excludeBaseline = !o.discover;
    const seenOrders = new Set<string>();
    if (!o.discover || baselineFailing.size === 0) {
      seenOrders.add(canonicalOrder(files).join('\n'));
    }
    const maxUnique =
      files.length <= 1 ? 1 : files.length === 2 ? 2 : files.length === 3 ? 6 : files.length === 4 ? 24 : Number.POSITIVE_INFINITY;
    const maxSeed = o.discoverStartSeed + Math.max(o.discoverSeeds * 10, 100);
    let triedUnique = 0;
    let fallback = initialFallback;

    for (let seed = o.discoverStartSeed; seed < maxSeed && triedUnique < o.discoverSeeds && seenOrders.size < maxUnique; seed++) {
      const order = seededOrder(files, seed);
      const signature = order.join('\n');
      if (seenOrders.has(signature)) continue;
      seenOrders.add(signature);
      triedUnique++;

      this.log(`Discover: seed ${seed} (${triedUnique}/${o.discoverSeeds})…`);
      const run = await this.suite('discover', order, seed);
      if (!run.ok) throw new RunFailed(`Discovery seed ${seed} failed: ${run.message}`);

      const failing = Object.keys(run.failures);
      const eligible = (excludeBaseline ? failing.filter((f) => !baselineFailing.has(f)) : failing).filter(
        (f) => (!o.victim || f === o.victim) && !this.rejectedOrdinary.has(f) && !this.rejectedUnstable.has(f),
      );
      if (eligible.length === 0) continue;

      this.log(`  seed ${seed} fails: ${eligible.join(', ')}`);
      const attempt = await this.chooseVictim(order, run.failures, baselineFailing);
      if (!('outcome' in attempt)) {
        this.state.orderSource = 'discover';
        this.state.seed = seed;
        this.state.order = order;
        return attempt;
      }
      if (!fallback || fallbackRank(attempt.outcome) > fallbackRank(fallback.outcome)) {
        fallback = attempt;
      }
    }

    if (fallback) return fallback;
    return this.finish(
      'no-failure-found',
      `No order-dependent failure found in ${triedUnique} unique seeded order(s). Try --seeds <n>, --order <file>, --reverse, or --seed <n>.`,
    );
  }

  private async chooseVictim(
    order: string[],
    failures: Record<string, string[]>,
    deprioritise: Set<string>,
  ): Promise<{ victim: string; target: string[]; prefix: string[] } | InvestigationResult> {
    const o = this.options;
    const failing = order.filter((f) => failures[f]);
    let candidates: string[];
    if (o.victim) {
      if (!failures[o.victim]) {
        return this.finish('not-reproduced', `${o.victim} did not fail in the investigated order.`);
      }
      if (this.rejectedUnstable.has(o.victim)) {
        return this.finish('unstable', `${o.victim} was already found unstable when run alone.`);
      }
      if (this.rejectedOrdinary.has(o.victim)) {
        return this.finish('ordinary-failure', `${o.victim} already failed when run alone.`);
      }
      candidates = [o.victim];
    } else {
      const fresh = failing.filter((f) => !this.rejectedOrdinary.has(f) && !this.rejectedUnstable.has(f));
      candidates = [...fresh.filter((f) => !deprioritise.has(f)), ...fresh.filter((f) => deprioritise.has(f))];
    }
    if (candidates.length === 0) {
      if (failing.some((f) => this.rejectedUnstable.has(f))) {
        return this.finish('unstable', 'Failing files did not behave consistently when re-run; they look intrinsically flaky rather than order dependent.');
      }
      if (failing.some((f) => this.rejectedOrdinary.has(f))) {
        return this.finish('ordinary-failure', 'Every failing file already failed when run alone; these are ordinary failures, not order-dependent ones.');
      }
      return this.finish('no-failure-found', 'No test file failed in the investigated order.');
    }

    for (const victim of candidates.slice(0, o.maxCandidates)) {
      let target = failures[victim] ?? [];
      if (o.testNames && o.testNames.length > 0) {
        target = target.filter((t) => o.testNames!.some((n) => t === n || t.endsWith(` > ${n}`)));
        if (target.length === 0) {
          this.candidates.push({ file: victim, result: 'no-target', detail: 'None of the --test names failed.' });
          continue;
        }
      }
      const prefix = order.slice(0, order.indexOf(victim));
      if (prefix.length === 0) {
        this.candidates.push({ file: victim, result: 'first-in-order', detail: 'Ran first, so its failure cannot be caused by an earlier file.' });
        continue;
      }
      this.log(`Victim candidate ${victim}: checking it passes alone ×${o.confirm}…`);
      const alone = await this.victimExperiment('victim-alone', [], victim, target, o.confirm);
      if (alone === 'expected-failure' || alone === 'unexpected-failure') {
        this.rejectedOrdinary.add(victim);
        this.candidates.push({ file: victim, result: 'ordinary-failure', detail: 'Fails when run alone.' });
        continue;
      }
      if (alone !== 'pass') {
        this.rejectedUnstable.add(victim);
        this.candidates.push({ file: victim, result: 'unstable', detail: `Alone: ${alone}.` });
        continue;
      }
      this.log(`Victim candidate ${victim}: reproducing after ${prefix.length} file(s) ×${o.confirm}…`);
      const reproduced = await this.victimExperiment('reproduce', prefix, victim, target, o.confirm);
      if (reproduced === 'expected-failure') {
        this.candidates.push({ file: victim, result: 'selected' });
        return { victim, target, prefix };
      }
      this.candidates.push({
        file: victim,
        result: reproduced === 'pass' ? 'not-reproduced' : 'unstable',
        detail: `Original prefix: ${reproduced}.`,
      });
    }

    const results = new Set(this.candidates.map((c) => c.result));
    if (results.has('unstable')) {
      return this.finish('unstable', 'Failing files did not behave consistently when re-run; they look intrinsically flaky rather than order dependent.');
    }
    if (results.has('not-reproduced')) {
      return this.finish('not-reproduced', 'The failure did not reproduce when the original order was re-run.');
    }
    const ordinary = this.candidates.filter((c) => c.result === 'ordinary-failure' || c.result === 'first-in-order');
    if (ordinary.length > 0) {
      const reasons = ordinary.map((c) => `${c.file}: ${c.detail ?? c.result}`).join(' ');
      return this.finish(
        'ordinary-failure',
        `Failing file(s) do not depend on an earlier file; this looks like an ordinary failure. ${reasons}`,
      );
    }
    return this.finish(
      'not-reproduced',
      'No failing file matched the --test filter; the selected test failure did not reproduce.',
    );
  }

  private checkLimits(): void {
    if (this.hooks.signal?.aborted) throw new Interrupted();
    if (this.runs >= this.options.maxRuns) throw new BudgetExhausted(`Run budget of ${this.options.maxRuns} test runs exhausted.`);
    if (this.options.maxTimeMs !== undefined && this.now() - this.startedAt >= this.options.maxTimeMs) {
      throw new BudgetExhausted(`Time budget of ${Math.round(this.options.maxTimeMs / 1000)}s exhausted.`);
    }
  }

  private async execute(sequence: string[], label: string): Promise<RunObservation> {
    this.checkLimits();
    this.runs++;
    const observation = await this.runner.run(sequence, label);
    if (this.hooks.signal?.aborted) throw new Interrupted();
    if (observation.kind === 'completed') {
      const mismatch = runProblem(observation);
      if (mismatch) {
        return { kind: 'runner-error', message: mismatch, durationMs: observation.durationMs, logFile: observation.logFile };
      }
    }
    return observation;
  }

  /** Full-suite run without a victim; records failing files. */
  private async suite(
    kind: 'baseline' | 'order' | 'discover',
    sequence: string[],
    seed?: number,
  ): Promise<{ ok: true; failures: Record<string, string[]> } | { ok: false; message: string }> {
    const key = JSON.stringify([kind, sequence]);
    const cached = this.store.find(key);
    const record = cached ?? (await this.recordSuite(kind, key, sequence, seed));
    if (cached) this.log(`  (cached ${cached.id})`);
    const run = record.runs[0];
    if (!run || run.kind !== 'completed') return { ok: false, message: run?.message ?? 'no result' };
    return { ok: true, failures: record.failures ?? {} };
  }

  private async recordSuite(
    kind: 'baseline' | 'order' | 'discover',
    key: string,
    sequence: string[],
    seed?: number,
  ): Promise<ExperimentRecord> {
    const id = this.store.nextId();
    const startedAt = new Date().toISOString();
    const observation = await this.execute(sequence, id);
    const failures = failuresByFile(observation);
    const record: ExperimentRecord = {
      id,
      kind,
      key,
      startedAt,
      sequence,
      seed,
      failures,
      runs: [toRunRecord(observation, { failures })],
    };
    this.store.append(record);
    this.experiments++;
    return record;
  }

  /** Run `[...prefix, victim]` `times` times and combine the verdicts. */
  private async victimExperiment(
    kind: ExperimentKind,
    prefix: string[],
    victim: string,
    target: string[],
    times: number,
  ): Promise<Verdict> {
    const sequence = [...prefix, victim];
    const key = JSON.stringify([kind, sequence, target, times]);
    const cached = this.store.find(key);
    if (cached?.verdict) return cached.verdict;

    const id = this.store.nextId();
    const startedAt = new Date().toISOString();
    const runs: RunRecord[] = [];
    for (let i = 0; i < times; i++) {
      const observation = await this.execute(sequence, times > 1 ? `${id}-${i + 1}` : id);
      const c = classify(observation, victim, target);
      runs.push(
        toRunRecord(observation, {
          verdict: c.verdict,
          victimFailing: c.victimFailing,
          victimErrors: victimErrors(observation, victim),
          message: c.note,
        }),
      );
      // Operational errors require a retry after the underlying issue is resolved.
      if (c.verdict === 'runner-error' || c.verdict === 'timeout') break;
    }
    const verdict = combine(runs.map((r) => r.verdict!));
    this.store.append({ id, kind, key, startedAt, sequence, victim, target, verdict, runs });
    this.experiments++;
    this.log(`  ${id} ${kind} [${prefix.length}+victim] → ${verdict}`);
    if (verdict === 'timeout' || verdict === 'runner-error') {
      throw new RunFailed(`${id} ${kind} (${verdict}): ${runs.at(-1)?.message ?? 'no result'}`);
    }
    return verdict;
  }
}

function victimErrors(observation: RunObservation, victim: string): { test: string; message: string }[] | undefined {
  if (observation.kind !== 'completed') return undefined;
  const m = observation.modules.find((x) => x.file === victim);
  if (!m) return undefined;
  const out: { test: string; message: string }[] = [];
  for (const t of m.tests) if (t.state === 'failed' && t.errors[0]) out.push({ test: t.name, message: t.errors[0].slice(0, MAX_ERROR_MESSAGE) });
  for (const e of m.moduleErrors.slice(0, 3)) out.push({ test: '<module error>', message: e.slice(0, MAX_ERROR_MESSAGE) });
  return out.length > 0 ? out : undefined;
}

function toRunRecord(observation: RunObservation, extra: Partial<RunRecord>): RunRecord {
  const base: RunRecord = {
    kind: observation.kind,
    durationMs: Math.round(observation.durationMs),
    logFile: observation.logFile,
  };
  if (observation.kind === 'completed') base.unhandledErrors = observation.unhandledErrors.length;
  else base.message = observation.message;
  return { ...base, ...stripUndefined(extra), message: extra.message ?? base.message };
}

function fallbackRank(outcome: Outcome): number {
  if (outcome === 'unstable') return 3;
  if (outcome === 'not-reproduced') return 2;
  if (outcome === 'ordinary-failure') return 1;
  return 0;
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}
