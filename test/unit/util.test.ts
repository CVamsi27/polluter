import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  VERSION,
  UsageError,
  normaliseTestPath,
  selectFiles,
  parseNumberOption,
  parseIntOption,
  readOrderFile,
} from '../../src/cli/util.js';
import { tempDir } from './helpers.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe('CLI option helpers', () => {
  it('reads the package version', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('parses integer options with fallbacks and bounds', () => {
    expect(parseIntOption('confirm', undefined, 3, 1)).toBe(3);
    expect(parseIntOption('confirm', '5', 3, 1)).toBe(5);
    expect(parseIntOption('seed', '0', 1, 0)).toBe(0);
    expect(() => parseIntOption('confirm', '0', 3, 1)).toThrow(UsageError);
    expect(() => parseIntOption('confirm', '1.5', 3, 1)).toThrow(/--confirm must be an integer/);
    expect(() => parseIntOption('confirm', 'abc', 3, 1)).toThrow(UsageError);
    expect(() => parseIntOption('confirm', '', 3, 1)).toThrow(UsageError);
  });

  it('parses positive number options', () => {
    expect(parseNumberOption('max-time', undefined)).toBeUndefined();
    expect(parseNumberOption('max-time', '2.5')).toBe(2.5);
    expect(() => parseNumberOption('max-time', '0')).toThrow(UsageError);
    expect(() => parseNumberOption('max-time', '-1')).toThrow(UsageError);
    expect(() => parseNumberOption('max-time', 'NaN')).toThrow(UsageError);
    expect(() => parseNumberOption('max-time', '')).toThrow(UsageError);
  });

  it('normalises absolute and relative test paths to project-relative POSIX paths', () => {
    const root = path.resolve('/tmp/polluter-project');
    expect(normaliseTestPath(root, 'src/a.test.ts')).toBe('src/a.test.ts');
    expect(normaliseTestPath(root, './src/a.test.ts')).toBe('src/a.test.ts');
    expect(normaliseTestPath(root, path.join(root, 'src', 'a.test.ts'))).toBe('src/a.test.ts');
    expect(normaliseTestPath(root, '../outside.test.ts')).toBe('../outside.test.ts');
  });

  it('reads order files ignoring blank lines and comments', () => {
    const t = tempDir();
    cleanups.push(t.cleanup);
    const file = path.join(t.dir, 'order.txt');
    writeFileSync(
      file,
      ['# CI order', '', '  src/b.test.ts  ', 'src/a.test.ts', '   # indented comment', `${path.join(t.dir, 'src/c.test.ts')}`, ''].join('\n'),
    );
    expect(readOrderFile(t.dir, file)).toEqual(['src/b.test.ts', 'src/a.test.ts', 'src/c.test.ts']);
    expect(readOrderFile(t.dir, 'order.txt')).toEqual(['src/b.test.ts', 'src/a.test.ts', 'src/c.test.ts']);
  });

  it('rejects a missing order file', () => {
    const t = tempDir();
    cleanups.push(t.cleanup);
    expect(() => readOrderFile(t.dir, 'missing.txt')).toThrow(UsageError);
    expect(() => readOrderFile(t.dir, 'missing.txt')).toThrow(/Order file not found/);
  });
});

it('selects whole directory components once and rejects unmatched selectors', () => {
  const files = ['lib/a.test.ts', 'library/b.test.ts', 'lib/sub/c.test.ts'];
  expect(selectFiles(files, ['lib', 'lib/sub'])).toEqual(['lib/a.test.ts', 'lib/sub/c.test.ts']);
  expect(() => selectFiles(files, ['lib', 'missing'])).toThrow(UsageError);
});

it('excludes literal files and directories and validates combined selections', () => {
  const files = ['lib/a.test.ts', 'lib/sub/b.test.ts', 'e2e/c.test.ts', 'e2e-extra/d.test.ts'];
  expect(selectFiles(files, [], ['e2e'])).toEqual(['lib/a.test.ts', 'lib/sub/b.test.ts', 'e2e-extra/d.test.ts']);
  expect(selectFiles(files, ['lib'], ['lib/sub'])).toEqual(['lib/a.test.ts']);
  expect(() => selectFiles(files, ['lib'], ['e2e'])).toThrow(/No Vitest files matched --exclude e2e/);
  expect(() => selectFiles(files, [], ['missing'])).toThrow(UsageError);
  expect(() => selectFiles(['a.test.ts'], [], ['a.test.ts'])).toThrow(/All Vitest test files were excluded/);
});
