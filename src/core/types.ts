/**
 * Runner-agnostic types shared by every module. `core` must never import a
 * specific test runner; adapters translate their results into these shapes.
 */

export type TestState = 'passed' | 'failed' | 'skipped' | 'pending';

export interface TestOutcome {
  /** Full test name, e.g. "suite > nested > case". */
  name: string;
  state: TestState;
  errors: string[];
}

export interface ModuleOutcome {
  /** Project-relative POSIX path of the test file. */
  file: string;
  state: 'passed' | 'failed' | 'skipped' | 'pending' | 'queued';
  tests: TestOutcome[];
  /** Errors not attached to a test (import/collection/hook failures). */
  moduleErrors: string[];
  durationMs?: number;
}

/** Result of executing one ordered sequence of test files once. */
export type RunObservation =
  | {
      kind: 'completed';
      requestedOrder: string[];
      actualOrder: string[];
      modules: ModuleOutcome[];
      unhandledErrors: string[];
      durationMs: number;
      logFile?: string;
    }
  | {
      kind: 'runner-error' | 'timeout';
      message: string;
      durationMs: number;
      logFile?: string;
    };

/** Executes an exact ordered sequence of files (project-relative). */
export interface SequenceRunner {
  run(files: string[], label: string): Promise<RunObservation>;
}

export type Verdict =
  | 'pass'
  | 'expected-failure'
  | 'unexpected-failure'
  | 'unstable'
  | 'runner-error'
  | 'timeout';

export type Outcome =
  | 'minimized'
  | 'not-reproduced'
  | 'ordinary-failure'
  | 'unstable'
  | 'budget-exhausted'
  | 'no-failure-found'
  | 'interrupted'
  | 'error';

/** Pseudo test name used when a module fails outside any test. */
export const MODULE_ERROR = '<module error>';
