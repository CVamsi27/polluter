import { UsageError } from './util.js';

export type OptionKind = 'boolean' | 'value' | 'multi';

export interface CommandSpec {
  options: Record<string, OptionKind>;
}

export interface ParsedArgs {
  flags: Set<string>;
  values: Map<string, string[]>;
  positionals: string[];
}

/**
 * Small, dependency-free parser for long options.
 * Supports `--name value`, `--name=value`, repeated `multi` options, `--`
 * to end option parsing, and `-h` as an alias for `--help`.
 */
export function parseArgs(argv: readonly string[], spec: CommandSpec): ParsedArgs {
  const flags = new Set<string>();
  const values = new Map<string, string[]>();
  const positionals: string[] = [];
  let literal = false;

  const addValue = (name: string, kind: OptionKind, value: string): void => {
    if (kind === 'value') {
      if (values.has(name)) throw new UsageError(`Option --${name} was given more than once.`);
      values.set(name, [value]);
      return;
    }
    const list = values.get(name) ?? [];
    list.push(value);
    values.set(name, list);
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (literal) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      literal = true;
      continue;
    }
    if (token === '-h') {
      flags.add('help');
      continue;
    }
    if (!token.startsWith('--')) {
      if (token.startsWith('-') && token.length > 1) throw new UsageError(`Unknown option ${token}.`);
      positionals.push(token);
      continue;
    }

    const body = token.slice(2);
    const eq = body.indexOf('=');
    const name = eq >= 0 ? body.slice(0, eq) : body;
    const inline = eq >= 0 ? body.slice(eq + 1) : undefined;
    const kind = spec.options[name] ?? (name === 'help' ? 'boolean' : undefined);
    if (!kind) throw new UsageError(`Unknown option --${name}.`);
    if (name === 'help') {
      flags.add('help');
      continue;
    }
    if (kind === 'boolean') {
      if (inline !== undefined) throw new UsageError(`Option --${name} does not take a value.`);
      flags.add(name);
      continue;
    }
    if (inline !== undefined) {
      addValue(name, kind, inline);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new UsageError(`Option --${name} requires a value.`);
    i++;
    addValue(name, kind, next);
  }

  return { flags, values, positionals };
}

export function getValue(parsed: ParsedArgs, name: string): string | undefined {
  return parsed.values.get(name)?.[0];
}

export function getValues(parsed: ParsedArgs, name: string): string[] {
  return parsed.values.get(name) ?? [];
}
