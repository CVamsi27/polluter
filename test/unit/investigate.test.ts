import { describe, expect, it } from 'vitest';
import { Investigation, type ExperimentStore, type InvestigateOptions } from '../../src/core/investigate.js';
import { seededOrder } from '../../src/core/order.js';
import type { RunObservation, SequenceRunner } from '../../src/core/types.js';
import { completed, MemoryStore } from './helpers.js';

class FakeRunner implements SequenceRunner {
  readonly calls: string[][] = [];
  constructor(private readonly behavior: (files: string[], label: string) => RunObservation | Promise<RunObservation>) {}
  async run(files: string[], label: string): Promise<RunObservation> {
    this.calls.push([...files]);
    return this.behavior(files, label);
  }
}

const FILES = ['a.test.ts', 'b.test.ts', 'polluter.test.ts', 'victim.test.ts', 'z.test.ts'];

function opts(over: Partial<InvestigateOptions> = {}): InvestigateOptions {
  return {
    files: [...FILES],
    confirm: 2,
    probeRuns: 1,
    discoverSeeds: 3,
    discoverStartSeed: 1,
    maxRuns: 200,
    maxCandidates: 10,
    ...over,
  };
}

/** victim fails exactly when `polluter.test.ts` ran before it. */
function simpleBehavior(files: string[]): RunObservation {
  const i = files.indexOf('victim.test.ts');
  const polluted = i >= 0 && files.slice(0, i).includes('polluter.test.ts');
  return completed(files, polluted ? { 'victim.test.ts': ['leaks'] } : {});
}

describe('Investigation: diagnosis outcomes', () => {
  it('finds and verifies a single polluter in the baseline order', async () => {
    const store = new MemoryStore();
    const runner = new FakeRunner((files) => simpleBehavior(files));
    const result = await new Investigation(runner, store, opts()).run();

    expect(result.outcome).toBe('minimized');
    expect(result.orderSource).toBe('baseline');
    expect(result.order).toEqual([...FILES].sort());
    expect(result.victim).toBe('victim.test.ts');
    expect(result.target).toEqual(['leaks']);
    expect(result.prefixLength).toBe(3);
    expect(result.minimal).toEqual(['polluter.test.ts']);
    expect(result.verification).toEqual({
      minimal: 'expected-failure',
      victimAlone: 'pass',
      removals: [{ file: 'polluter.test.ts', verdict: 'pass' }],
    });
    expect(result.candidates).toContainEqual({ file: 'victim.test.ts', result: 'selected' });
    expect(result.message).toContain('victim.test.ts fails after 1 polluter file(s): polluter.test.ts');
    expect(result.message).toContain('Verified ×2');
    expect(result.runs).toBeGreaterThan(0);
    // Every recorded experiment has at least one run and a unique id.
    expect(store.records.length).toBe(result.experiments);
    expect(new Set(store.records.map((r) => r.id)).size).toBe(store.records.length);
    expect(store.records.every((r) => r.runs.length > 0)).toBe(true);
  });

  it('keeps two interacting polluters in order and verifies each removal', async () => {
    const files = ['a.test.ts', 'b.test.ts', 'n.test.ts', 'p1.test.ts', 'p2.test.ts', 'victim.test.ts'];
    const behavior = (seq: string[]): RunObservation => {
      const i = seq.indexOf('victim.test.ts');
      const prefix = i >= 0 ? seq.slice(0, i) : [];
      const fails = prefix.includes('p1.test.ts') && prefix.includes('p2.test.ts');
      return completed(seq, fails ? { 'victim.test.ts': ['leaks'] } : {});
    };
    const store = new MemoryStore();
    const result = await new Investigation(new FakeRunner((f) => behavior(f)), store, opts({ files })).run();

    expect(result.outcome).toBe('minimized');
    expect(result.minimal).toEqual(['p1.test.ts', 'p2.test.ts']);
    expect(result.verification?.removals).toEqual([
      { file: 'p1.test.ts', verdict: 'pass' },
      { file: 'p2.test.ts', verdict: 'pass' },
    ]);
    expect(result.target).toEqual(['leaks']);
  });

  it('ignores unrelated noise files during minimisation', async () => {
    const files = ['n1.test.ts', 'n2.test.ts', 'n3.test.ts', 'n4.test.ts', 'p.test.ts', 'n5.test.ts', 'victim.test.ts'];
    const behavior = (seq: string[]): RunObservation => {
      const i = seq.indexOf('victim.test.ts');
      const prefix = i >= 0 ? seq.slice(0, i) : [];
      return completed(seq, prefix.includes('p.test.ts') ? { 'victim.test.ts': ['leaks'] } : {});
    };
    const result = await new Investigation(new FakeRunner((f) => behavior(f)), new MemoryStore(), opts({ files })).run();
    expect(result.outcome).toBe('minimized');
    expect(result.minimal).toEqual(['p.test.ts']);
  });

  it('reports an ordinary failure when the victim also fails alone', async () => {
    const behavior = (seq: string[]): RunObservation => completed(seq, { 'victim.test.ts': ['always'] });
    const store = new MemoryStore();
    const result = await new Investigation(new FakeRunner((f) => behavior(f)), store, opts()).run();
    expect(result.outcome).toBe('ordinary-failure');
    expect(result.minimal).toBeUndefined();
    expect(result.verification).toBeUndefined();
    expect(result.candidates).toContainEqual({ file: 'victim.test.ts', result: 'ordinary-failure', detail: 'Fails when run alone.' });
    expect(result.message).toContain('ordinary');
  });

  it('reports a failing file that runs first as not order-dependent', async () => {
    const files = ['a-victim.test.ts', 'b.test.ts'];
    const behavior = (seq: string[]): RunObservation => completed(seq, { 'a-victim.test.ts': ['always'] });
    const result = await new Investigation(new FakeRunner((f) => behavior(f)), new MemoryStore(), opts({ files })).run();
    expect(result.outcome).toBe('ordinary-failure');
    expect(result.candidates).toEqual([
      { file: 'a-victim.test.ts', result: 'first-in-order', detail: 'Ran first, so its failure cannot be caused by an earlier file.' },
    ]);
  });

  it('skips an ordinary failure and keeps looking for an order-dependent victim', async () => {
    const files = ['a.test.ts', 'ordinary.test.ts', 'polluter.test.ts', 'victim.test.ts'];
    const behavior = (seq: string[]): RunObservation => {
      const i = seq.indexOf('victim.test.ts');
      const prefix = i >= 0 ? seq.slice(0, i) : [];
      return completed(seq, {
        'ordinary.test.ts': ['ordinary'],
        ...(prefix.includes('polluter.test.ts') ? { 'victim.test.ts': ['leaks'] } : {}),
      });
    };
    const result = await new Investigation(new FakeRunner((f) => behavior(f)), new MemoryStore(), opts({ files })).run();
    expect(result.outcome).toBe('minimized');
    expect(result.victim).toBe('victim.test.ts');
    expect(result.minimal).toEqual(['polluter.test.ts']);
    expect(result.candidates).toEqual([
      { file: 'ordinary.test.ts', result: 'ordinary-failure', detail: 'Fails when run alone.' },
      { file: 'victim.test.ts', result: 'selected' },
    ]);
  });

  it('reports unstable when the victim alone disagrees across repeats', async () => {
    let aloneCalls = 0;
    const behavior = (seq: string[]): RunObservation => {
      if (seq.length === 1 && seq[0] === 'victim.test.ts') {
        aloneCalls++;
        return completed(seq, aloneCalls % 2 === 1 ? { 'victim.test.ts': ['leaks'] } : {});
      }
      return simpleBehavior(seq);
    };
    const result = await new Investigation(new FakeRunner((f) => behavior(f)), new MemoryStore(), opts()).run();
    expect(result.outcome).toBe('unstable');
    expect(result.minimal).toBeUndefined();
    expect(aloneCalls).toBe(2);
    expect(result.candidates).toContainEqual({ file: 'victim.test.ts', result: 'unstable', detail: 'Alone: unstable.' });
  });

  it('reports unstable when reproducing the original prefix disagrees', async () => {
    let reproduceCalls = 0;
    const behavior = (seq: string[]): RunObservation => {
      if (seq.length === 1) return completed(seq, {});
      if (seq.includes('z.test.ts')) return completed(seq, { 'victim.test.ts': ['leaks'] });
      if (seq.includes('victim.test.ts')) {
        reproduceCalls++;
        return completed(seq, reproduceCalls % 2 === 1 ? { 'victim.test.ts': ['leaks'] } : {});
      }
      return completed(seq, {});
    };
    const result = await new Investigation(new FakeRunner((f) => behavior(f)), new MemoryStore(), opts()).run();
    expect(result.outcome).toBe('unstable');
    expect(reproduceCalls).toBe(2);
    expect(result.candidates).toContainEqual({ file: 'victim.test.ts', result: 'unstable', detail: 'Original prefix: unstable.' });
  });

  it('reports not-reproduced when the prefix does not reproduce the failure again', async () => {
    const behavior = (seq: string[]): RunObservation => {
      // Fails only in the first full-suite baseline (which contains z.test.ts).
      const i = seq.indexOf('victim.test.ts');
      const prefix = i >= 0 ? seq.slice(0, i) : [];
      const fails = seq.includes('z.test.ts') && prefix.includes('polluter.test.ts');
      return completed(seq, fails ? { 'victim.test.ts': ['leaks'] } : {});
    };
    const result = await new Investigation(new FakeRunner((f) => behavior(f)), new MemoryStore(), opts()).run();
    expect(result.outcome).toBe('not-reproduced');
    expect(result.candidates).toContainEqual({ file: 'victim.test.ts', result: 'not-reproduced', detail: 'Original prefix: pass.' });
    expect(result.candidates.some((c) => c.result === 'selected')).toBe(false);
  });

  it('reports no-failure-found when every order passes', async () => {
    const runner = new FakeRunner((files) => completed(files, {}));
    const result = await new Investigation(runner, new MemoryStore(), opts()).run();
    expect(result.outcome).toBe('no-failure-found');
    expect(result.candidates).toEqual([]);
    // Baseline + discoverSeeds full-suite runs.
    expect(result.runs).toBe(4);
  });

  it('uses an explicit order and validates it', async () => {
    const order = ['z.test.ts', 'polluter.test.ts', 'victim.test.ts', 'a.test.ts', 'b.test.ts'];
    const runner = new FakeRunner((files) => simpleBehavior(files));
    const result = await new Investigation(runner, new MemoryStore(), opts({ order: { source: 'explicit', files: order } })).run();
    expect(result.outcome).toBe('minimized');
    expect(result.orderSource).toBe('explicit');
    expect(result.order).toEqual(order);
    expect(result.minimal).toEqual(['polluter.test.ts']);
  });

  it('rejects explicit orders with unknown or duplicate files', async () => {
    const runner = new FakeRunner((files) => simpleBehavior(files));
    const unknown = await new Investigation(
      runner,
      new MemoryStore(),
      opts({ order: { source: 'explicit', files: ['nope.test.ts'] } }),
    ).run();
    expect(unknown.outcome).toBe('error');
    expect(unknown.message).toContain('not in the suite');

    const duplicate = await new Investigation(
      runner,
      new MemoryStore(),
      opts({ order: { source: 'explicit', files: ['a.test.ts', 'a.test.ts'] } }),
    ).run();
    expect(duplicate.outcome).toBe('error');
    expect(duplicate.message).toContain('duplicate');
  });

  it('uses a seeded order as the investigated order', async () => {
    const files = FILES;
    let seed = 1;
    while (true) {
      const order = seededOrder(files, seed);
      if (order.indexOf('polluter.test.ts') < order.indexOf('victim.test.ts')) break;
      seed++;
    }
    const runner = new FakeRunner((seq) => simpleBehavior(seq));
    const result = await new Investigation(runner, new MemoryStore(), opts({ order: { source: 'seed', seed } })).run();
    expect(result.outcome).toBe('minimized');
    expect(result.orderSource).toBe('seed');
    expect(result.seed).toBe(seed);
    expect(result.order).toEqual(seededOrder(files, seed));
  });

  it('finds a failure in a seeded order via discovery', async () => {
    const files = ['a.test.ts', 'n1.test.ts', 'n2.test.ts', 'p.test.ts', 'victim.test.ts'];
    let discoveredSeed = -1;
    let discoveredPrefix: string[] = [];
    for (let seed = 1; seed <= 60; seed++) {
      const order = seededOrder(files, seed);
      const i = order.indexOf('victim.test.ts');
      if (i > 0 && i < files.length - 1 && order.slice(0, i).includes('p.test.ts')) {
        discoveredSeed = seed;
        discoveredPrefix = order.slice(0, i);
        break;
      }
    }
    expect(discoveredSeed).toBeGreaterThan(0);

    const behavior = (seq: string[]): RunObservation => {
      const i = seq.indexOf('victim.test.ts');
      const prefix = i >= 0 ? seq.slice(0, i) : [];
      const fails =
        i >= 0 && prefix.length > 0 && prefix.includes('p.test.ts') && prefix.every((f) => discoveredPrefix.includes(f));
      return completed(seq, fails ? { 'victim.test.ts': ['leaks'] } : {});
    };

    const runner = new FakeRunner((seq, label) => behavior(seq));
    const result = await new Investigation(
      runner,
      new MemoryStore(),
      opts({ files, discoverSeeds: discoveredSeed, order: undefined }),
    ).run();
    expect(result.outcome).toBe('minimized');
    expect(result.orderSource).toBe('discover');
    expect(result.seed).toBe(discoveredSeed);
    expect(result.order).toEqual(seededOrder(files, discoveredSeed));
    expect(result.minimal).toEqual(['p.test.ts']);

    // Canonical baseline passed; discovery ran seeds 1..discoveredSeed.
    const fullRuns = runner.calls.filter((c) => c.length === files.length);
    expect(fullRuns[0]).toEqual([...files].sort());
    expect(fullRuns.length).toBe(discoveredSeed + 1);
  });

  it('skips the baseline candidate when --discover is set', async () => {
    // Baseline order and a seeded order both fail; with --discover the seeded
    // order is investigated instead of the baseline order.
    const files = ['a.test.ts', 'polluter.test.ts', 'victim.test.ts'];
    let seed = 1;
    while (!(seededOrder(files, seed).indexOf('polluter.test.ts') < seededOrder(files, seed).indexOf('victim.test.ts'))) seed++;
    const behavior = (seq: string[]): RunObservation => {
      const i = seq.indexOf('victim.test.ts');
      const prefix = i >= 0 ? seq.slice(0, i) : [];
      return completed(seq, prefix.includes('polluter.test.ts') ? { 'victim.test.ts': ['leaks'] } : {});
    };
    const runner = new FakeRunner((seq) => behavior(seq));
    const result = await new Investigation(
      runner,
      new MemoryStore(),
      opts({ files, discover: true, discoverSeeds: 1, discoverStartSeed: seed }),
    ).run();
    expect(result.orderSource).toBe('discover');
    expect(result.seed).toBe(seed);
    expect(result.outcome).toBe('minimized');
    expect(result.minimal).toEqual(['polluter.test.ts']);
    // Baseline + seed order are the first two full-suite runs.
    expect(runner.calls[0]).toEqual([...files].sort());
    expect(runner.calls[1]).toEqual(seededOrder(files, seed));
  });

  it('falls back from an ordinary baseline candidate to seeded discovery', async () => {
    const files = ['a.test.ts', 'ordinary.test.ts', 'victim.test.ts'];
    const seedOrder = seededOrder(files, 2);
    const prefix = seedOrder.slice(0, seedOrder.indexOf('victim.test.ts'));
    const behavior = (seq: string[]): RunObservation => {
      if (seq.length === files.length) {
        // Baseline always has ordinary failing; a seeded order additionally fails victim.
        if (seq.includes('ordinary.test.ts')) {
          if (seq.join(',') === [...files].sort().join(',')) return completed(seq, { 'ordinary.test.ts': ['always'] });
          if (seq.includes('victim.test.ts') && seq.indexOf('victim.test.ts') > 0) {
            return completed(seq, { 'ordinary.test.ts': ['always'], 'victim.test.ts': ['leaks'] });
          }
        }
      }
      if (seq.length === 1 && seq[0] === 'ordinary.test.ts') return completed(seq, { 'ordinary.test.ts': ['always'] });
      const i = seq.indexOf('victim.test.ts');
      const pre = i >= 0 ? seq.slice(0, i) : [];
      const polluted = pre.length > 0 && pre.every((f) => prefix.includes(f));
      return completed(seq, polluted ? { 'victim.test.ts': ['leaks'] } : {});
    };
    // Pick a seed where victim is not first so the fallback path is exercised.
    let seed = 1;
    while (seed <= 60) {
      const o = seededOrder(files, seed);
      if (o.indexOf('victim.test.ts') > 0) break;
      seed++;
    }
    const runner = new FakeRunner((seq) => behavior(seq));
    const result = await new Investigation(
      runner,
      new MemoryStore(),
      opts({ files, discoverSeeds: seed, discoverStartSeed: seed }),
    ).run();
    expect(result.outcome).toBe('minimized');
    expect(result.victim).toBe('victim.test.ts');
  });
});

describe('Investigation: targets and victims', () => {
  it('narrows the target to matching --test names', async () => {
    const behavior = (seq: string[]): RunObservation => {
      const i = seq.indexOf('victim.test.ts');
      const prefix = i >= 0 ? seq.slice(0, i) : [];
      return completed(seq, prefix.includes('polluter.test.ts') ? { 'victim.test.ts': ['leaks', 'also leaks'] } : {});
    };
    const result = await new Investigation(
      new FakeRunner((f) => behavior(f)),
      new MemoryStore(),
      opts({ testNames: ['also leaks'] }),
    ).run();
    expect(result.outcome).toBe('minimized');
    expect(result.target).toEqual(['also leaks']);
    expect(result.minimal).toEqual(['polluter.test.ts']);
  });

  it('matches --test by suffix through the test hierarchy', async () => {
    const behavior = (seq: string[]): RunObservation => {
      const i = seq.indexOf('victim.test.ts');
      const prefix = i >= 0 ? seq.slice(0, i) : [];
      return completed(seq, prefix.includes('polluter.test.ts') ? { 'victim.test.ts': ['suite > nested > leaks'] } : {});
    };
    const result = await new Investigation(
      new FakeRunner((f) => behavior(f)),
      new MemoryStore(),
      opts({ testNames: ['leaks', 'nested > leaks'] }),
    ).run();
    expect(result.outcome).toBe('minimized');
    expect(result.target).toEqual(['suite > nested > leaks']);
  });

  it('reports not-reproduced when no failing test matches --test', async () => {
    const behavior = (seq: string[]): RunObservation => {
      const i = seq.indexOf('victim.test.ts');
      const prefix = i >= 0 ? seq.slice(0, i) : [];
      return completed(seq, prefix.includes('polluter.test.ts') ? { 'victim.test.ts': ['leaks'] } : {});
    };
    const result = await new Investigation(
      new FakeRunner((f) => behavior(f)),
      new MemoryStore(),
      opts({ testNames: ['does-not-exist'] }),
    ).run();
    expect(result.outcome).toBe('not-reproduced');
    expect(result.candidates).toEqual([
      { file: 'victim.test.ts', result: 'no-target', detail: 'None of the --test names failed.' },
    ]);
    expect(result.message.toLowerCase()).toContain('match');
  });

  it('uses an explicit victim and rejects one that did not fail', async () => {
    const behavior = (seq: string[]): RunObservation => {
      const i = seq.indexOf('victim.test.ts');
      const prefix = i >= 0 ? seq.slice(0, i) : [];
      return completed(seq, prefix.includes('polluter.test.ts') ? { 'victim.test.ts': ['leaks'] } : {});
    };
    const ok = await new Investigation(
      new FakeRunner((f) => behavior(f)),
      new MemoryStore(),
      opts({ victim: 'victim.test.ts' }),
    ).run();
    expect(ok.outcome).toBe('minimized');
    expect(ok.victim).toBe('victim.test.ts');

    const absent = await new Investigation(
      new FakeRunner((f) => behavior(f)),
      new MemoryStore(),
      opts({ victim: 'z.test.ts' }),
    ).run();
    expect(absent.outcome).toBe('not-reproduced');
    expect(absent.message).toContain('z.test.ts did not fail');
  });

  it('respects maxCandidates', async () => {
    const files = ['a-ordinary.test.ts', 'b.test.ts', 'z-victim.test.ts'];
    const behavior = (seq: string[]): RunObservation => {
      const i = seq.indexOf('z-victim.test.ts');
      const prefix = i >= 0 ? seq.slice(0, i) : [];
      return completed(seq, {
        'a-ordinary.test.ts': ['always'],
        ...(prefix.includes('b.test.ts') ? { 'z-victim.test.ts': ['leaks'] } : {}),
      });
    };
    const limited = await new Investigation(
      new FakeRunner((f) => behavior(f)),
      new MemoryStore(),
      opts({ files, maxCandidates: 1 }),
    ).run();
    expect(limited.outcome).toBe('ordinary-failure');
    expect(limited.candidates).toHaveLength(1);
    expect(limited.candidates[0]?.file).toBe('a-ordinary.test.ts');

    const full = await new Investigation(
      new FakeRunner((f) => behavior(f)),
      new MemoryStore(),
      opts({ files, maxCandidates: 5 }),
    ).run();
    expect(full.outcome).toBe('minimized');
    expect(full.victim).toBe('z-victim.test.ts');
    expect(full.minimal).toEqual(['b.test.ts']);
  });

  it('rejects an empty suite and an unknown explicit victim', async () => {
    const runner = new FakeRunner((files) => completed(files, {}));
    const empty = await new Investigation(runner, new MemoryStore(), opts({ files: [] })).run();
    expect(empty.outcome).toBe('error');
    expect(empty.message).toContain('No test files');
    expect(runner.calls).toHaveLength(0);

    const unknown = await new Investigation(
      runner,
      new MemoryStore(),
      opts({ victim: 'missing.test.ts' }),
    ).run();
    expect(unknown.outcome).toBe('error');
    expect(unknown.message).toContain('not a test file');
    expect(runner.calls).toHaveLength(0);
  });
});

describe('Investigation: runner errors and budgets', () => {
  it('reports error when the baseline runner errors or times out', async () => {
    const timeout = await new Investigation(
      new FakeRunner(() => ({ kind: 'timeout', message: 'timed out after 10ms', durationMs: 10 })),
      new MemoryStore(),
      opts(),
    ).run();
    expect(timeout.outcome).toBe('error');
    expect(timeout.message).toContain('Baseline run failed: timed out');
    expect(timeout.runs).toBe(1);

    const runnerError = await new Investigation(
      new FakeRunner(() => ({ kind: 'runner-error', message: 'driver crashed', durationMs: 10 })),
      new MemoryStore(),
      opts(),
    ).run();
    expect(runnerError.outcome).toBe('error');
    expect(runnerError.message).toContain('driver crashed');
  });

  it('reports error when the explicit order run fails', async () => {
    let n = 0;
    const runner = new FakeRunner((files) => {
      n++;
      return n === 1 ? completed(files, {}) : { kind: 'timeout', message: 'order timed out', durationMs: 5 };
    });
    const result = await new Investigation(
      runner,
      new MemoryStore(),
      opts({ order: { source: 'explicit', files: [...FILES].reverse() } }),
    ).run();
    expect(result.outcome).toBe('error');
    expect(result.message).toContain('Order run failed: order timed out');
  });

  it('stops with budget-exhausted before the first run when maxRuns is 0', async () => {
    const runner = new FakeRunner((f) => simpleBehavior(f));
    const result = await new Investigation(runner, new MemoryStore(), opts({ maxRuns: 0 })).run();
    expect(result.outcome).toBe('budget-exhausted');
    expect(result.runs).toBe(0);
    expect(runner.calls).toHaveLength(0);
    expect(result.message).toContain('Run budget of 0');
    expect(result.message).toContain('incomplete');
  });

  it('keeps a partial prefix when the run budget is exhausted during minimisation', async () => {
    const runner = new FakeRunner((f) => simpleBehavior(f));
    const result = await new Investigation(runner, new MemoryStore(), opts({ confirm: 1, maxRuns: 3 })).run();
    // baseline (1) + victim alone (2) + reproduce (3); first ddmin probe is refused.
    expect(result.outcome).toBe('budget-exhausted');
    expect(result.runs).toBe(3);
    expect(runner.calls).toHaveLength(3);
    expect(result.victim).toBe('victim.test.ts');
    expect(result.partial).toEqual(['a.test.ts', 'b.test.ts', 'polluter.test.ts']);
    expect(result.minimal).toBeUndefined();
    expect(result.message).toContain('Run budget of 3');
  });

  it('enforces the time budget with a monotonic clock', async () => {
    let clock = 0;
    const runner = new FakeRunner((files) => {
      const obs = simpleBehavior(files);
      clock += 1000;
      return obs;
    });
    const result = await new Investigation(
      runner,
      new MemoryStore(),
      opts({ confirm: 1, maxTimeMs: 1500 }),
      { now: () => clock },
    ).run();
    expect(result.outcome).toBe('budget-exhausted');
    expect(result.runs).toBe(2);
    expect(result.message).toContain('Time budget');
  });
});

describe('Investigation: caching, resume, and interruption', () => {
  it('resumes from the journal after budget exhaustion without repeating cached probes', async () => {
    const store = new MemoryStore();
    const counts = new Map<string, number>();
    const behavior = (files: string[]): RunObservation => {
      const k = JSON.stringify(files);
      counts.set(k, (counts.get(k) ?? 0) + 1);
      return simpleBehavior(files);
    };

    const first = await new Investigation(
      new FakeRunner((f) => behavior(f)),
      store,
      opts({ confirm: 1, maxRuns: 3 }),
    ).run();
    expect(first.outcome).toBe('budget-exhausted');
    const recordsAfterFirst = store.records.length;

    const runner2 = new FakeRunner((f) => behavior(f));
    const second = await new Investigation(runner2, store, opts({ confirm: 1, maxRuns: 200 })).run();
    expect(second.outcome).toBe('minimized');
    expect(second.minimal).toEqual(['polluter.test.ts']);
    expect(store.records.length).toBeGreaterThan(recordsAfterFirst);
    // Baseline, victim-alone, and reproduce probes were cached, not repeated.
    expect(counts.get(JSON.stringify([...FILES].sort()))).toBe(1);
    expect(counts.get(JSON.stringify(['victim.test.ts']))).toBe(1);
    expect(counts.get(JSON.stringify(['a.test.ts', 'b.test.ts', 'polluter.test.ts', 'victim.test.ts']))).toBe(1);
    // The resume performed new work (ddmin/verification) but fewer runs than a fresh investigation.
    expect(runner2.calls.length).toBeGreaterThan(0);
    expect(second.runs).toBeLessThan(first.runs + 50);
  });

  it('replaying a finished investigation against the store uses zero new runs', async () => {
    const store = new MemoryStore();
    const first = await new Investigation(new FakeRunner((f) => simpleBehavior(f)), store, opts()).run();
    expect(first.outcome).toBe('minimized');

    const runner2 = new FakeRunner((f) => simpleBehavior(f));
    const second = await new Investigation(runner2, store, opts()).run();
    expect(second.outcome).toBe('minimized');
    expect(second.minimal).toEqual(['polluter.test.ts']);
    expect(second.runs).toBe(0);
    expect(second.experiments).toBe(0);
    expect(runner2.calls).toHaveLength(0);
    expect(store.records.length).toBe(first.experiments);
  });

  it('marks the investigation interrupted when aborted before starting', async () => {
    const controller = new AbortController();
    controller.abort();
    const runner = new FakeRunner((f) => simpleBehavior(f));
    const result = await new Investigation(runner, new MemoryStore(), opts(), { signal: controller.signal }).run();
    expect(result.outcome).toBe('interrupted');
    expect(result.runs).toBe(0);
    expect(runner.calls).toHaveLength(0);
    expect(result.message).toContain('Interrupted');
  });

  it('keeps completed evidence on interruption and resumes from it', async () => {
    const controller = new AbortController();
    const store = new MemoryStore();
    let runner: FakeRunner;
    runner = new FakeRunner((files) => {
      if (runner.calls.length === 2) controller.abort();
      return simpleBehavior(files);
    });
    const first = await new Investigation(runner, store, opts({ confirm: 1 }), { signal: controller.signal }).run();
    expect(first.outcome).toBe('interrupted');
    expect(store.records).toHaveLength(1);
    expect(store.records[0]?.kind).toBe('baseline');
    expect(first.runs).toBe(2);

    const runner2 = new FakeRunner((files) => simpleBehavior(files));
    const second = await new Investigation(runner2, store, opts({ confirm: 1 })).run();
    expect(second.outcome).toBe('minimized');
    expect(second.minimal).toEqual(['polluter.test.ts']);
    // Baseline was not run again on resume.
    expect(runner2.calls).not.toContainEqual([...FILES].sort());
  });

  it('does not let later records with the same key overwrite the first', () => {
    const store: ExperimentStore = new MemoryStore();
    const record = {
      id: store.nextId(),
      kind: 'probe' as const,
      key: 'same',
      startedAt: '2026-01-01T00:00:00.000Z',
      sequence: ['a', 'victim'],
      verdict: 'pass' as const,
      runs: [],
    };
    store.append(record);
    store.append({ ...record, id: store.nextId(), verdict: 'expected-failure' });
    expect(store.find('same')?.verdict).toBe('pass');
    expect(store.find('same')?.id).toBe('e0001');
  });
});

describe('incomplete evidence', () => {
  it('does not report a clean search when a seed times out', async () => {
    const runner = new FakeRunner((files, label) =>
      label === 'e0002' ? { kind: 'timeout', message: 'too slow', durationMs: 50 } : completed(files));
    const result = await new Investigation(runner, new MemoryStore(), opts()).run();
    expect(result.outcome).toBe('error');
    expect(result.message).toContain('seed 1');
    expect(result.message).toContain('too slow');
  });

  it('rejects a baseline that started files out of order', async () => {
    const runner = new FakeRunner(files => completed(files, {}, { actualOrder: [...files].reverse() }));
    const result = await new Investigation(runner, new MemoryStore(), opts()).run();
    expect(result.outcome).toBe('error');
    expect(result.message).toContain('did not honour');
  });

  it('keeps a probe timeout distinct from test instability', async () => {
    const runner = new FakeRunner(files => files.length === 1
      ? { kind: 'timeout', message: 'worker stuck', durationMs: 100 } : simpleBehavior(files));
    const result = await new Investigation(runner, new MemoryStore(), opts()).run();
    expect(result.outcome).toBe('error');
    expect(result.message).toContain('worker stuck');
  });
});

it('rejects a baseline with unhandled worker errors', async () => {
  const runner = new FakeRunner(files => completed(files, {}, { unhandled: ['worker crashed'] }));
  const result = await new Investigation(runner, new MemoryStore(), opts()).run();
  expect(result.outcome).toBe('error');
  expect(result.message).toContain('unhandled');
});

describe('Investigation: reverse order and smarter discovery', () => {
  it('finds and minimizes a reverse-order pollution failure', async () => {
    const files = ['aa-victim.test.ts', 'mm-noise.test.ts', 'zz-polluter.test.ts'];
    const behavior = (seq: string[]): RunObservation => {
      const i = seq.indexOf('aa-victim.test.ts');
      const polluted = i >= 0 && seq.slice(0, i).includes('zz-polluter.test.ts');
      return completed(seq, polluted ? { 'aa-victim.test.ts': ['leaks'] } : {});
    };
    const runner = new FakeRunner((seq) => behavior(seq));
    const result = await new Investigation(runner, new MemoryStore(), opts({ files, order: { source: 'reverse' } })).run();
    expect(result.outcome).toBe('minimized');
    expect(result.orderSource).toBe('reverse');
    expect(result.order).toEqual(['zz-polluter.test.ts', 'mm-noise.test.ts', 'aa-victim.test.ts']);
    expect(result.minimal).toEqual(['zz-polluter.test.ts']);
  });

  it('continues discovery past an ordinary failure without re-testing it alone', async () => {
    const files = ['a.test.ts', 'b.test.ts', 'ordinary.test.ts', 'p.test.ts', 'victim.test.ts'];
    let ordinaryAloneCalls = 0;
    // Pick two seeds: first fails only ordinary (after index 0), second fails both ordinary and victim (after p).
    let ordinaryOnlySeed = -1;
    let victimSeed = -1;
    for (let s = 1; s <= 100; s++) {
      const o = seededOrder(files, s);
      if (ordinaryOnlySeed < 0 && o.indexOf('ordinary.test.ts') > 0 && o.indexOf('p.test.ts') > o.indexOf('victim.test.ts')) {
        ordinaryOnlySeed = s;
      } else if (
        ordinaryOnlySeed > 0 &&
        s > ordinaryOnlySeed &&
        o.indexOf('p.test.ts') < o.indexOf('victim.test.ts') &&
        o.indexOf('victim.test.ts') > 0
      ) {
        victimSeed = s;
        break;
      }
    }
    expect(ordinaryOnlySeed).toBeGreaterThan(0);
    expect(victimSeed).toBeGreaterThan(ordinaryOnlySeed);

    const runner = new FakeRunner((seq) => {
      if (seq.length === 1 && seq[0] === 'ordinary.test.ts') {
        ordinaryAloneCalls++;
        return completed(seq, { 'ordinary.test.ts': ['always'] });
      }
      const isBaseline = seq.join(',') === [...files].sort().join(',');
      const i = seq.indexOf('victim.test.ts');
      const polluted = !isBaseline && i >= 0 && seq.slice(0, i).includes('p.test.ts');
      return completed(seq, {
        ...(seq.includes('ordinary.test.ts') ? { 'ordinary.test.ts': ['always'] } : {}),
        ...(polluted ? { 'victim.test.ts': ['leaks'] } : {}),
      });
    });

    const result = await new Investigation(
      runner,
      new MemoryStore(),
      opts({
        files,
        discover: true,
        discoverStartSeed: ordinaryOnlySeed,
        discoverSeeds: victimSeed - ordinaryOnlySeed + 1,
      }),
    ).run();
    expect(result.outcome).toBe('minimized');
    expect(result.victim).toBe('victim.test.ts');
    expect(result.minimal).toEqual(['p.test.ts']);
    // ordinary.test.ts was tested alone once (confirm=2 -> 2 runs) and not re-tested on subsequent seeds.
    expect(ordinaryAloneCalls).toBe(2);
  });

  it('deduplicates permutations and stops after exhausting unique orders on small suites', async () => {
    const twoFiles = ['a.test.ts', 'b.test.ts'];
    const runner2 = new FakeRunner((seq) => completed(seq, {}));
    const result2 = await new Investigation(runner2, new MemoryStore(), opts({ files: twoFiles, discoverSeeds: 25 })).run();
    expect(result2.outcome).toBe('no-failure-found');
    // Baseline (canonical) + the single other unique permutation = 2 runs total.
    expect(result2.runs).toBe(2);

    const threeFiles = ['a.test.ts', 'b.test.ts', 'c.test.ts'];
    const runner3 = new FakeRunner((seq) => completed(seq, {}));
    const result3 = await new Investigation(runner3, new MemoryStore(), opts({ files: threeFiles, discoverSeeds: 25 })).run();
    expect(result3.outcome).toBe('no-failure-found');
    // 3! = 6 unique permutations total (1 baseline + 5 discovery).
    expect(result3.runs).toBe(6);
    const uniqueOrders = new Set(runner3.calls.map((c) => c.join(',')));
    expect(uniqueOrders.size).toBe(6);
  });
});
