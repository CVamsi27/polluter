import { MODULE_ERROR, type ModuleOutcome, type RunObservation, type Verdict } from './types.js';

/** Names of failing tests in a module, plus MODULE_ERROR for non-test failures. */
export function failingTests(module: ModuleOutcome): string[] {
  const failing = module.tests.filter((t) => t.state === 'failed').map((t) => t.name);
  if (module.moduleErrors.length > 0 || (module.state === 'failed' && failing.length === 0)) {
    failing.push(MODULE_ERROR);
  }
  return [...new Set(failing)];
}

/** Map of file -> failing test names, for every failing file in a run. */
export function failuresByFile(observation: RunObservation): Record<string, string[]> {
  if (observation.kind !== 'completed') return {};
  const out: Record<string, string[]> = {};
  for (const m of observation.modules) {
    const failing = failingTests(m);
    if (failing.length > 0) out[m.file] = failing;
  }
  return out;
}

export interface Classification {
  verdict: Verdict;
  /** Failing tests observed in the victim (empty when it passed). */
  victimFailing: string[];
  note?: string;
}

/**
 * Classify one run with respect to the victim file and its target failure.
 * `expected-failure` requires every target test to fail.
 */
export function classify(observation: RunObservation, victim: string, target: readonly string[]): Classification {
  if (observation.kind !== 'completed') {
    return { verdict: observation.kind, victimFailing: [], note: observation.message };
  }

  const mismatch = runProblem(observation);
  if (mismatch) return { verdict: 'runner-error', victimFailing: [], note: mismatch };

  const module = observation.modules.find((m) => m.file === victim);
  if (!module) return { verdict: 'runner-error', victimFailing: [], note: `Victim ${victim} did not run.` };
  if (module.state === 'queued' || module.state === 'pending') {
    return { verdict: 'runner-error', victimFailing: [], note: `Victim ${victim} did not finish (state: ${module.state}).` };
  }

  const victimFailing = failingTests(module);
  if (victimFailing.length === 0) {
    if (module.state === 'skipped') return { verdict: 'unexpected-failure', victimFailing, note: 'Victim was skipped.' };
    return { verdict: 'pass', victimFailing };
  }
  const failing = new Set(victimFailing);
  if (target.length > 0 && target.every((t) => failing.has(t))) return { verdict: 'expected-failure', victimFailing };
  return { verdict: 'unexpected-failure', victimFailing };
}

/** A partial execution cannot establish a clean run or a reliable reproduction. */
export function runProblem(observation: Extract<RunObservation, { kind: 'completed' }>): string | undefined {
  const mismatch = orderMismatch(observation.requestedOrder, observation.actualOrder);
  if (mismatch) return mismatch;
  if (observation.unhandledErrors.length) {
    return `Runner reported ${observation.unhandledErrors.length} unhandled error(s). Check the private runner log.`;
  }
  return undefined;
}

export function orderMismatch(requested: readonly string[], actual: readonly string[]): string | undefined {
  const requestedSet = new Set(requested);
  const unexpected = actual.filter((f) => !requestedSet.has(f));
  if (unexpected.length > 0) return `Runner executed files that were not requested: ${unexpected.join(', ')}`;
  if (requested.length !== actual.length || requested.some((file, i) => file !== actual[i])) {
    return `Runner did not honour the requested order (expected ${requested.join(' → ')}, got ${actual.join(' → ')}).`;
  }
  return undefined;
}

/** Combine verdicts from repeated runs of the same experiment. */
export function combine(verdicts: readonly Verdict[]): Verdict {
  const operational = verdicts.find((v) => v === 'runner-error' || v === 'timeout');
  if (operational) return operational;
  const first = verdicts[0];
  if (first === undefined) return 'runner-error';
  return verdicts.every((v) => v === first) ? first : 'unstable';
}
