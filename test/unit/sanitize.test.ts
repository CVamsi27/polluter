import { describe, expect, it } from 'vitest';
import { redactPaths, sanitizeJournal, sanitizeManifest } from '../../src/capsule/sanitize.js';
import { makeJournal, makeManifest } from './helpers.js';

const ROOT = '/Users/alice/work/secret-project';
const HOME = '/Users/alice';

describe('redactPaths', () => {
  it('replaces absolute project paths, normalised separators, and file URLs', () => {
    expect(redactPaths(`${ROOT}/src/a.test.ts`, ROOT, HOME)).toBe('<root>/src/a.test.ts');
    expect(redactPaths(`file://${ROOT}/src/a.test.ts`, ROOT, HOME)).toBe('<root>/src/a.test.ts');
    expect(redactPaths('at /Users/alice/notes.txt', ROOT, HOME)).toBe('at ~/notes.txt');
    expect(redactPaths('nothing to hide', ROOT, HOME)).toBe('nothing to hide');
  });

  it('does not replace trivial one-character roots or homes', () => {
    expect(redactPaths('/a/b', '/', '/')).toBe('/a/b');
  });

  it('handles regex-special characters in paths', () => {
    const root = '/tmp/proj (copy) [v2]+';
    expect(redactPaths(`in ${root}/x`, root, '/home/u')).toBe('in <root>/x');
  });
});

describe('sanitizeManifest', () => {
  function manifestWithSecrets() {
    return makeManifest({
      root: ROOT,
      message: `Failure at ${ROOT}/src/z.test.ts near ${HOME}/.cache`,
      argv: ['investigate', '--config', `${ROOT}/vitest.config.ts`],
      options: { ...makeManifest().options, config: `${ROOT}/vitest.config.ts` },
      suite: { ...makeManifest().suite, configFile: `${ROOT}/vitest.config.ts` },
      warnings: [`log in ${ROOT}/logs`],
      replay: `npx polluter replay ${ROOT}/.polluter/latest`,
      result: {
        ...makeManifest().result!,
        candidates: [
          { file: 'src/z.test.ts', result: 'unstable', detail: `Error at ${ROOT}/src/z.test.ts via ${HOME}/x` },
          { file: 'src/m.test.ts', result: 'selected' },
        ],
      },
    });
  }

  it('redacts every string in the manifest and marks the root', () => {
    const sanitized = sanitizeManifest(manifestWithSecrets(), { root: ROOT, home: HOME, includeErrors: false });
    const text = JSON.stringify(sanitized);
    expect(text).not.toContain(ROOT);
    expect(text).not.toContain(HOME);
    expect(sanitized.root).toBe('<root>');
    expect(sanitized.options.config).toBe('<root>/vitest.config.ts');
    expect(sanitized.suite.configFile).toBe('<root>/vitest.config.ts');
    expect(sanitized.argv).toEqual(['investigate', '--config', '<root>/vitest.config.ts']);
    expect(sanitized.message).toBe('Failure at <root>/src/z.test.ts near ~/.cache');
    expect(sanitized.warnings).toEqual(['log in <root>/logs']);
    expect(sanitized.replay).toContain('<root>/.polluter/latest');
    expect(sanitized.result?.candidates[0]?.detail).toBe('Error at <root>/src/z.test.ts via ~/x');
    expect(sanitized.result?.candidates[1]?.detail).toBeUndefined();
  });

  it('lists every redaction and whether errors were kept', () => {
    const withoutErrors = sanitizeManifest(manifestWithSecrets(), { root: ROOT, home: HOME, includeErrors: false });
    expect(withoutErrors.redactions?.length).toBeGreaterThanOrEqual(4);
    expect(withoutErrors.redactions?.join(' ')).toContain('Error messages were removed');
    expect(withoutErrors.redactions?.join(' ')).toContain('Raw runner logs are not included');

    const withErrors = sanitizeManifest(manifestWithSecrets(), { root: ROOT, home: HOME, includeErrors: true });
    expect(withErrors.redactions?.join(' ')).toContain('Error messages were kept');
  });

  it('does not mutate the input manifest', () => {
    const original = manifestWithSecrets();
    const before = JSON.stringify(original);
    sanitizeManifest(original, { root: ROOT, home: HOME, includeErrors: false });
    expect(JSON.stringify(original)).toBe(before);
  });
});

describe('sanitizeJournal', () => {
  it('drops raw log paths, run messages, and victim errors by default', () => {
    const journal = makeJournal();
    journal[2] = {
      id: 'e0003',
      kind: 'probe',
      key: 'timeout-key',
      startedAt: '2026-12-19T00:00:02.000Z',
      sequence: ['src/z.test.ts'],
      victim: 'src/z.test.ts',
      target: ['leaks'],
      verdict: 'timeout',
      runs: [
        {
          kind: 'timeout',
          durationMs: 30000,
          verdict: 'timeout',
          message: `killed while writing ${ROOT}/tmp and ${HOME}/file`,
          logFile: `${ROOT}/.polluter/logs/e0003.log`,
        },
      ],
    };
    const sanitized = sanitizeJournal(journal, { root: ROOT, home: HOME, includeErrors: false });
    const text = JSON.stringify(sanitized);
    expect(text).not.toContain(ROOT);
    expect(text).not.toContain(HOME);
    expect(text).not.toContain('.polluter/logs');
    expect(text).not.toContain('logFile');
    expect(text).not.toContain('victimErrors');
    expect(sanitized[1]?.runs[0]).not.toHaveProperty('message');
    expect(sanitized[2]?.runs[0]).not.toHaveProperty('message');
    expect(sanitized[2]?.runs[0]?.kind).toBe('timeout');
    expect(sanitized[2]?.runs[0]?.durationMs).toBe(30000);
    // Non-sensitive evidence is preserved.
    expect(sanitized[0]?.failures).toEqual({ 'src/z.test.ts': ['leaks'] });
    expect(sanitized[1]?.verdict).toBe('expected-failure');
    expect(sanitized[1]?.runs[0]?.verdict).toBe('expected-failure');
  });

  it('keeps path-redacted run messages and victim errors when requested', () => {
    const journal = makeJournal();
    journal[1]!.runs[0]!.victimErrors = [
      { test: 'leaks', message: `Error at ${ROOT}/src/z.test.ts:3 <script>alert(1)</script> near ${HOME}/tmp` },
    ];
    journal.push({
      id: 'e0003',
      kind: 'probe',
      key: 'timeout-key',
      startedAt: '2026-12-19T00:00:02.000Z',
      sequence: ['src/z.test.ts'],
      verdict: 'timeout',
      runs: [
        {
          kind: 'timeout',
          durationMs: 30000,
          verdict: 'timeout',
          message: `killed while writing ${ROOT}/tmp and ${HOME}/file`,
          logFile: `${ROOT}/.polluter/logs/e0003.log`,
        },
      ],
    });
    const sanitized = sanitizeJournal(journal, { root: ROOT, home: HOME, includeErrors: true });
    const text = JSON.stringify(sanitized);
    expect(text).not.toContain(ROOT);
    expect(text).not.toContain(HOME);
    expect(text).not.toContain('logFile');
    expect(sanitized[2]?.runs[0]?.message).toBe('killed while writing <root>/tmp and ~/file');
    expect(sanitized[1]?.runs[0]?.victimErrors?.[0]?.message).toBe(
      'Error at <root>/src/z.test.ts:3 <script>alert(1)</script> near ~/tmp',
    );
  });

  it('does not mutate the input journal', () => {
    const journal = makeJournal();
    const before = JSON.stringify(journal);
    sanitizeJournal(journal, { root: ROOT, home: HOME, includeErrors: false });
    expect(JSON.stringify(journal)).toBe(before);
  });
});

it('omits operational error text from exported summaries unless explicitly requested', () => {
  const manifest = makeManifest({ status: 'error', message: `Discovery seed 7 failed: private-detail at ${ROOT}/config.ts` });
  const safe = sanitizeManifest(manifest, { root: ROOT, includeErrors: false });
  expect(safe.status).toBe('error');
  expect(JSON.stringify(safe)).not.toContain('private-detail');
  const detailed = sanitizeManifest(manifest, { root: ROOT, includeErrors: true });
  expect(detailed.message).toContain('private-detail at <root>/config.ts');
});

it('redacts object keys containing project or home paths', () => {
  const manifest = makeManifest({
    root: ROOT,
    result: {
      ...makeManifest().result!,
      baselineFailures: {
        [`${ROOT}/a.test.ts`]: ['boom'],
        [`${HOME}/b.test.ts`]: ['kaput'],
      },
    },
  });
  const safeManifest = sanitizeManifest(manifest, { root: ROOT, home: HOME, includeErrors: false });
  expect(safeManifest.result?.baselineFailures).toEqual({
    '<root>/a.test.ts': ['boom'],
    '~/b.test.ts': ['kaput'],
  });
  expect(JSON.stringify(safeManifest)).not.toContain(ROOT);
  expect(JSON.stringify(safeManifest)).not.toContain(HOME);

  const journal = makeJournal();
  journal[0]!.failures = {
    [`${ROOT}/a.test.ts`]: ['boom'],
    [`${HOME}/b.test.ts`]: ['kaput'],
  };
  const safeJournal = sanitizeJournal(journal, { root: ROOT, home: HOME, includeErrors: false });
  expect(safeJournal[0]?.failures).toEqual({
    '<root>/a.test.ts': ['boom'],
    '~/b.test.ts': ['kaput'],
  });
  expect(JSON.stringify(safeJournal)).not.toContain(ROOT);
  expect(JSON.stringify(safeJournal)).not.toContain(HOME);
});
