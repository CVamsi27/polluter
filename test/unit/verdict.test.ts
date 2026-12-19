import { describe, expect, it } from 'vitest';
import { classify, combine, failingTests, failuresByFile, orderMismatch } from '../../src/core/verdict.js';
import { MODULE_ERROR, type RunObservation } from '../../src/core/types.js';
import { completed, testModule } from './helpers.js';

describe('failingTests / failuresByFile', () => {
  it('lists failed tests and adds the module-error pseudo test', () => {
    const m = testModule('a.test.ts', [
      { name: 'ok', state: 'passed' },
      { name: 'bad', state: 'failed' },
      { name: 'also bad', state: 'failed' },
    ]);
    expect(failingTests(m)).toEqual(['bad', 'also bad']);

    const importFailure = testModule('b.test.ts', [], { state: 'failed', moduleErrors: ['cannot import'] });
    expect(failingTests(importFailure)).toEqual([MODULE_ERROR]);

    const hookFailure = testModule('c.test.ts', [{ name: 'ok', state: 'passed' }], {
      state: 'failed',
      moduleErrors: ['beforeAll threw'],
    });
    expect(failingTests(hookFailure)).toEqual([MODULE_ERROR]);

    expect(failingTests(testModule('d.test.ts', [{ name: 'ok', state: 'passed' }]))).toEqual([]);
    expect(failingTests(testModule('e.test.ts', [], { state: 'skipped' }))).toEqual([]);
  });

  it('maps failing files for completed runs only', () => {
    const obs = completed(['a', 'b', 'c'], { b: ['x'] }, { moduleErrors: { c: ['boom'] } });
    expect(failuresByFile(obs)).toEqual({ b: ['x'], c: [MODULE_ERROR] });
    expect(failuresByFile({ kind: 'timeout', message: 'slow', durationMs: 5 })).toEqual({});
    expect(failuresByFile({ kind: 'runner-error', message: 'bad', durationMs: 5 })).toEqual({});
  });
});

describe('classify', () => {
  const pass = completed(['a', 'victim'], {});
  const failBoth = completed(['a', 'victim'], { victim: ['t1', 't2'] });

  it('classifies a passing victim as pass', () => {
    expect(classify(pass, 'victim', ['t1'])).toEqual({ verdict: 'pass', victimFailing: [] });
  });

  it('requires every target test to fail for expected-failure', () => {
    expect(classify(failBoth, 'victim', ['t1']).verdict).toBe('expected-failure');
    expect(classify(failBoth, 'victim', ['t1', 't2']).verdict).toBe('expected-failure');
    expect(classify(failBoth, 'victim', ['t1', 't3']).verdict).toBe('unexpected-failure');
  });

  it('reports unexpected-failure when only non-target tests fail', () => {
    const obs = completed(['victim'], { victim: ['other'] });
    const c = classify(obs, 'victim', ['t1']);
    expect(c.verdict).toBe('unexpected-failure');
    expect(c.victimFailing).toEqual(['other']);
  });

  it('treats target-less failures and module errors as expected only when targeted', () => {
    expect(classify(failBoth, 'victim', []).verdict).toBe('unexpected-failure');
    const importFailure = completed(['a', 'victim'], {}, { moduleErrors: { victim: ['cannot import'] } });
    expect(classify(importFailure, 'victim', [MODULE_ERROR]).verdict).toBe('expected-failure');
    expect(classify(importFailure, 'victim', ['t1']).verdict).toBe('unexpected-failure');
  });

  it('returns runner-error when the victim did not run', () => {
    const c = classify(completed(['a'], {}), 'victim', ['t1']);
    expect(c.verdict).toBe('runner-error');
    expect(c.note).toContain('did not run');
  });

  it('returns runner-error for queued or pending victim modules', () => {
    for (const state of ['queued', 'pending'] as const) {
      const obs: RunObservation = {
        kind: 'completed',
        requestedOrder: ['victim'],
        actualOrder: ['victim'],
        modules: [testModule('victim', [], { state })],
        unhandledErrors: [],
        durationMs: 1,
      };
      const c = classify(obs, 'victim', ['t1']);
      expect(c.verdict).toBe('runner-error');
      expect(c.note).toContain(state);
    }
  });

  it('returns unexpected-failure when the victim was skipped', () => {
    const obs: RunObservation = {
      kind: 'completed',
      requestedOrder: ['victim'],
      actualOrder: ['victim'],
      modules: [testModule('victim', [], { state: 'skipped' })],
      unhandledErrors: [],
      durationMs: 1,
    };
    const c = classify(obs, 'victim', ['t1']);
    expect(c.verdict).toBe('unexpected-failure');
    expect(c.note).toBe('Victim was skipped.');
  });

  it('returns runner-error when actual order differs from requested order', () => {
    const obs = completed(['a', 'victim'], { victim: ['t1'] }, { actualOrder: ['victim', 'a'] });
    const c = classify(obs, 'victim', ['t1']);
    expect(c.verdict).toBe('runner-error');
    expect(c.note).toContain('did not honour the requested order');
  });

  it('passes through timeout and runner-error observations', () => {
    expect(classify({ kind: 'timeout', message: 'killed', durationMs: 10 }, 'victim', ['t1'])).toEqual({
      verdict: 'timeout',
      victimFailing: [],
      note: 'killed',
    });
    expect(classify({ kind: 'runner-error', message: 'boom', durationMs: 10 }, 'victim', ['t1'])).toEqual({
      verdict: 'runner-error',
      victimFailing: [],
      note: 'boom',
    });
  });
});

describe('orderMismatch', () => {
  it('requires every requested file to start exactly once', () => {
    expect(orderMismatch(['a', 'b', 'c'], ['a', 'b', 'c'])).toBeUndefined();
    expect(orderMismatch(['a', 'b', 'c'], ['a', 'c'])).toContain('did not honour');
    expect(orderMismatch(['a', 'b'], [])).toContain('did not honour');
    expect(orderMismatch(['a'], ['a', 'a'])).toContain('did not honour');
  });

  it('rejects reordered, duplicated, or unrequested files', () => {
    expect(orderMismatch(['a', 'b', 'c'], ['a', 'c', 'b'])).toContain('did not honour');
    expect(orderMismatch(['a', 'b', 'c'], ['a', 'a', 'b', 'c'])).toContain('did not honour');
    expect(orderMismatch(['a', 'b'], ['a', 'x', 'b'])).toContain('not requested');
  });
});

describe('combine', () => {
  it('returns the shared verdict when all runs agree', () => {
    expect(combine(['pass', 'pass', 'pass'])).toBe('pass');
    expect(combine(['expected-failure', 'expected-failure'])).toBe('expected-failure');
  });

  it('returns unstable when completed verdicts disagree', () => {
    expect(combine(['expected-failure', 'pass'])).toBe('unstable');
    expect(combine(['unexpected-failure', 'pass'])).toBe('unstable');
  });

  it('gives operational failures precedence over disagreement', () => {
    expect(combine(['pass', 'runner-error', 'pass'])).toBe('runner-error');
    expect(combine(['runner-error', 'timeout'])).toBe('runner-error');
    expect(combine(['timeout', 'runner-error'])).toBe('timeout');
  });

  it('treats an empty list as runner-error', () => {
    expect(combine([])).toBe('runner-error');
  });
});
