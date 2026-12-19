import { describe, expect, it } from 'vitest';
import { getValue, getValues, parseArgs } from '../../src/cli/args.js';
import { UsageError } from '../../src/cli/util.js';

const spec = {
  options: {
    root: 'value' as const,
    project: 'multi' as const,
    discover: 'boolean' as const,
    help: 'boolean' as const,
  },
};

describe('parseArgs', () => {
  it('parses values, inline values, repeatable options, booleans, and positionals', () => {
    const parsed = parseArgs(
      ['latest', '--root', '/tmp/proj', '--project=web', '--project', 'api', '--discover'],
      spec,
    );
    expect(parsed.positionals).toEqual(['latest']);
    expect(getValue(parsed, 'root')).toBe('/tmp/proj');
    expect(getValues(parsed, 'project')).toEqual(['web', 'api']);
    expect(parsed.flags.has('discover')).toBe(true);
    expect(parsed.flags.has('help')).toBe(false);
  });

  it('treats -h and --help as help', () => {
    expect(parseArgs(['-h'], spec).flags.has('help')).toBe(true);
    expect(parseArgs(['--help'], spec).flags.has('help')).toBe(true);
  });

  it('treats -- as the end of options', () => {
    const parsed = parseArgs(['--root', 'x', '--', '--not-an-option', '-h'], spec);
    expect(parsed.positionals).toEqual(['--not-an-option', '-h']);
    expect(getValue(parsed, 'root')).toBe('x');
  });

  it('accepts values that start with a single dash and empty inline values', () => {
    const parsed = parseArgs(['--project', '-weird', '--root='], spec);
    expect(getValues(parsed, 'project')).toEqual(['-weird']);
    expect(getValue(parsed, 'root')).toBe('');
  });

  it('rejects unknown options and commands-level tokens', () => {
    expect(() => parseArgs(['--wat'], spec)).toThrow(UsageError);
    expect(() => parseArgs(['--wat'], spec)).toThrow(/Unknown option --wat/);
    expect(() => parseArgs(['-x'], spec)).toThrow(/Unknown option -x/);
  });

  it('rejects missing values, duplicate single values, and values on booleans', () => {
    expect(() => parseArgs(['--root'], spec)).toThrow(/requires a value/);
    expect(() => parseArgs(['--root', '--discover'], spec)).toThrow(/requires a value/);
    expect(() => parseArgs(['--root', 'a', '--root', 'b'], spec)).toThrow(/more than once/);
    expect(() => parseArgs(['--discover=yes'], spec)).toThrow(/does not take a value/);
  });

  it('allows repeated booleans harmlessly', () => {
    const parsed = parseArgs(['--discover', '--discover'], spec);
    expect(parsed.flags.has('discover')).toBe(true);
  });

  it('returns undefined/empty defaults for absent options', () => {
    const parsed = parseArgs([], spec);
    expect(getValue(parsed, 'root')).toBeUndefined();
    expect(getValues(parsed, 'project')).toEqual([]);
    expect(parsed.positionals).toEqual([]);
  });
});
