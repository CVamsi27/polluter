#!/usr/bin/env node
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  Capsule,
  SCHEMA_VERSION,
  newInvestigationId,
  resolveCapsuleDir,
  setLatest,
  stateDir,
  writeJsonAtomic,
  type Manifest,
} from '../capsule/capsule.js';
import { compareFingerprints, computeFingerprint, type FingerprintDifference } from '../capsule/fingerprint.js';
import { sanitizeJournal, sanitizeManifest } from '../capsule/sanitize.js';
import {
  Investigation,
  type ExperimentRecord,
  type InvestigateOptions,
} from '../core/investigate.js';
import type { Outcome, Verdict } from '../core/types.js';
import { classify, combine } from '../core/verdict.js';
import { renderReport } from '../report/html.js';
import { VitestRunner, type SuiteInfo } from '../runner-vitest/adapter.js';
import { getValue, getValues, parseArgs, type CommandSpec, type ParsedArgs } from './args.js';
import {
  UsageError,
  VERSION,
  normaliseTestPath,
  selectFiles,
  parseNumberOption,
  parseIntOption,
  readOrderFile,
} from './util.js';

const MAIN_HELP = `polluter ${VERSION} — find the test file that pollutes another in a Vitest suite.

Usage:
  polluter investigate [options]     Find, minimise, and verify an order-dependent failure
  polluter replay [capsule]          Re-run a capsule's minimal sequence
  polluter verify [capsule]          Check checkout compatibility and re-verify the minimal sequence
  polluter export [capsule]          Write a sanitised, shareable export of a capsule
  polluter help [command]            Show help for a command
  polluter --version                 Print the version

A capsule may be an investigation id, a capsule directory, or "latest" (default).
Polluter writes only under .polluter/ and never edits project files or tests.
Exit codes: 0 = completed diagnosis / verified, 1 = incomplete, failed, or not reproduced, 2 = usage error.`;

const INVESTIGATE_HELP = `Usage: polluter investigate [options]

Runs the suite in canonical (sorted) order, validates failing files against the
same files run alone, minimises the preceding files with delta debugging, then
verifies that the minimised sequence reproduces and every polluter is required.

Order:
  --discover               Search seeded orders directly instead of trying the baseline failures first
  --reverse                Investigate the reverse canonical file order
  --seeds <n>              Number of seeded orders to try when discovering (default 25)
  --start-seed <n>         First seed to try (default 1)
  --seed <n>               Investigate this exact seeded order
  --order <file>           Investigate an exact order (one test file path per line; # comments allowed)

Target:
  --victim <file>          Only consider this failing test file
  --test <name>            Only treat matching victim tests as the target failure (repeatable; exact or " > " suffix)
  --max-candidates <n>     Maximum failing files to validate as victim (default 8)

Budget and timing:
  --confirm <n>            Repetitions for victim validation and final verification (default 3)
  --probe-runs <n>         Repetitions per minimisation probe (default 1)
  --max-runs <n>           Maximum test runs for this invocation (default 300)
  --max-time <seconds>     Maximum wall time for this invocation (optional)
  --timeout <seconds>      Timeout per test run (default 60)

Project:
  --root <dir>             Project root (default: current directory)
  --config <file>          Vitest config file (default: let Vitest discover it)
  --include <path>         Select a test file or directory (literal, repeatable)
  --exclude <path>         Exclude a test file or directory (literal, repeatable)
  --project <name>         Restrict to a Vitest project (repeatable or comma-separated)
  --no-isolate             Override Vitest file isolation to false (recorded in capsule)

Output:
  --json                   Write a JSON summary to stdout and send progress logs to stderr

Resume:
  --resume <capsule>       Continue an interrupted or budget-exhausted investigation from its journal
                           (may be combined with --root, --max-runs, --max-time, --timeout, and --json)

Supported runner: Vitest 3.2+, 4.x, and 5.x, file-level ordering only.
Examples:
  polluter investigate --discover
  polluter investigate --reverse
  polluter investigate --seed 184302
  polluter investigate --order ci-order.txt`;

const REPLAY_HELP = `Usage: polluter replay [capsule] [options]

Re-runs the capsule's minimal sequence (polluters followed by the victim) in a
fresh process and reports the verdict for each run. A mismatch in the recorded
environment fingerprint is printed as a warning; use "verify" to enforce it.

Options:
  --times <n>        Number of replay runs (default 1)
  --timeout <sec>    Timeout per run (default: the capsule's timeout)
  --root <dir>       Project root (default: current directory)
  --json             Write a JSON summary to stdout and send warnings to stderr
  --help             Show this help

Exit code is 0 only when every replay run reproduces the recorded target failure.`;

const VERIFY_HELP = `Usage: polluter verify [capsule] [options]

Compares the current checkout's fingerprint with the recorded capsule. Major
differences (Node, Vitest, config/lockfile/test-list hashes, git revision, …)
stop verification unless --force is given. Then re-runs:
  * the victim alone (must pass),
  * the minimal sequence (must reproduce the target failure),
  * each polluter removed (target must no longer reproduce).

Options:
  --confirm <n>      Repetitions per check (default: the capsule's confirm)
  --timeout <sec>    Timeout per run (default: the capsule's timeout)
  --force            Run checks even when the environment fingerprint differs
  --root <dir>       Project root (default: current directory)
  --json             Write a JSON summary to stdout and send logs to stderr
  --help             Show this help

Exit code is 0 only when the environment is compatible and every check passes.`;

const EXPORT_HELP = `Usage: polluter export [capsule] [options]

Writes a sanitised export containing manifest.json, journal.jsonl, and
report.html (no JavaScript, no raw runner logs). Absolute project paths are
replaced with <root>, home paths with ~, and every redaction is listed in the
manifest. Exports are always sanitised; --sanitize is accepted for clarity.

Options:
  --out <dir>        Destination directory (default: .polluter/exports/<id>)
  --sanitize         Accepted explicitly; exports are sanitised by default
  --include-errors   Keep error messages and victim errors, with paths redacted
                     (default: drop them)
  --root <dir>       Project root (default: current directory)
  --json             Write a JSON summary to stdout and send logs to stderr
  --help             Show this help`;

const HELP_BY_COMMAND: Record<string, string> = {
  investigate: INVESTIGATE_HELP,
  replay: REPLAY_HELP,
  verify: VERIFY_HELP,
  export: EXPORT_HELP,
};

const INVESTIGATE_SPEC: CommandSpec = {
  options: {
    root: 'value',
    config: 'value',
    project: 'multi',
    include: 'multi',
    exclude: 'multi',
    'no-isolate': 'boolean',
    order: 'value',
    seed: 'value',
    reverse: 'boolean',
    discover: 'boolean',
    seeds: 'value',
    'start-seed': 'value',
    victim: 'value',
    test: 'multi',
    confirm: 'value',
    'probe-runs': 'value',
    'max-runs': 'value',
    'max-time': 'value',
    timeout: 'value',
    'max-candidates': 'value',
    resume: 'value',
    json: 'boolean',
    help: 'boolean',
  },
};

const REPLAY_SPEC: CommandSpec = {
  options: { root: 'value', timeout: 'value', times: 'value', json: 'boolean', help: 'boolean' },
};

const VERIFY_SPEC: CommandSpec = {
  options: { root: 'value', timeout: 'value', confirm: 'value', force: 'boolean', json: 'boolean', help: 'boolean' },
};

const EXPORT_SPEC: CommandSpec = {
  options: { root: 'value', out: 'value', sanitize: 'boolean', 'include-errors': 'boolean', json: 'boolean', help: 'boolean' },
};

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function resolveRoot(p: ParsedArgs): string {
  const raw = getValue(p, 'root');
  if (raw !== undefined && raw.trim() === '') throw new UsageError('Option --root requires a directory.');
  const root = path.resolve(raw ?? process.cwd());
  let isDir = false;
  try {
    isDir = existsSync(root) && statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new UsageError(`--root is not a directory: ${root}`);
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

function resolveConfig(root: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (raw.trim() === '') throw new UsageError('Option --config requires a path.');
  const full = path.resolve(root, raw);
  if (!existsSync(full)) throw new UsageError(`Config file not found: ${raw}`);
  return full;
}

function parseProjectList(p: ParsedArgs): string[] | undefined {
  const raw = getValues(p, 'project');
  if (raw.length === 0) return undefined;
  const names = raw
    .flatMap((value) => value.split(','))
    .map((name) => name.trim());
  if (names.some((name) => name.length === 0)) throw new UsageError('Option --project requires a non-empty project name.');
  return [...new Set(names)];
}

function parseTestNames(p: ParsedArgs): string[] | undefined {
  const raw = getValues(p, 'test');
  if (raw.length === 0) return undefined;
  const names = raw.map((name) => name.trim());
  if (names.some((name) => name.length === 0)) throw new UsageError('Option --test requires a non-empty test name.');
  return names;
}

function expectPositionals(p: ParsedArgs, max: number): void {
  if (p.positionals.length > max) {
    throw new UsageError(`Unexpected argument "${p.positionals[max]}".`);
  }
}

function makeLogger(json: boolean): (message: string) => void {
  return (message: string) => {
    if (json) console.error(message);
    else console.log(message);
  };
}

function activeProjectList(suite: SuiteInfo, selectedFiles: string[]) {
  const counts = new Map<string, number>();
  for (const file of selectedFiles) {
    const name = suite.fileProjects[file] ?? '';
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const byName = new Map(suite.projects.map((project) => [project.name, project]));
  return [...counts.entries()].map(([name, fileCount]) => {
    const info = byName.get(name);
    return {
      name,
      fileCount,
      isolate: info?.isolate,
      pool: info?.pool,
      groupOrder: info?.groupOrder ?? 0,
    };
  });
}

function checkProjectInterleaving(suite: SuiteInfo, selectedFiles: string[]): void {
  const active = activeProjectList(suite, selectedFiles);
  if (active.length <= 1) return;
  const hasUnisolated = active.some((project) => project.isolate === false);
  const differsIsolate = new Set(active.map((project) => project.isolate)).size > 1;
  const differsGroupOrder = new Set(active.map((project) => project.groupOrder)).size > 1;
  if (!hasUnisolated && !differsIsolate && !differsGroupOrder) return;
  const lines = active.map(
    (project) =>
      `  - ${project.name || '(root)'}: ${project.fileCount} file(s), isolate=${String(project.isolate ?? 'default')}, pool=${String(project.pool ?? 'default')}`,
  );
  const unisolated = active.filter((project) => project.isolate === false && project.name);
  const suggestion =
    unisolated.length > 0 ? ` Try --project ${unisolated[0]!.name} to investigate the non-isolated project first.` : '';
  throw new Error(
    `Selected test files span multiple Vitest projects with incompatible isolation or group ordering; choose one with --project <name>:\n${lines.join('\n')}${suggestion ? `\n${suggestion.trimStart()}` : ''}`,
  );
}

function logActiveProjects(
  suite: SuiteInfo,
  selectedFiles: string[],
  noIsolate: boolean,
  log: (message: string) => void,
): void {
  const active = activeProjectList(suite, selectedFiles);
  if (active.length === 0) return;
  const summary = active
    .map(
      (project) =>
        `${project.name || '(root)'} (${project.fileCount}, isolate=${String(project.isolate ?? 'default')}, pool=${String(project.pool ?? 'default')})`,
    )
    .join(', ');
  log(`Projects: ${summary}`);
  if (!noIsolate && active.every((project) => project.isolate === true)) {
    log('Note: file isolation is enabled in all selected projects; pass --no-isolate to test shared-worker readiness.');
  }
}

function makeRunner(options: {
  root: string;
  config?: string;
  project?: string[];
  isolate?: boolean;
  timeoutMs: number;
  logDir?: string;
}): VitestRunner {
  return new VitestRunner({
    root: options.root,
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.project !== undefined ? { project: options.project } : {}),
    ...(options.isolate !== undefined ? { isolate: options.isolate } : {}),
    timeoutMs: options.timeoutMs,
    ...(options.logDir !== undefined ? { logDir: options.logDir } : {}),
  });
}

function secondsToMs(seconds: number | undefined, fallbackSeconds: number): number {
  return Math.max(1, Math.round((seconds ?? fallbackSeconds) * 1000));
}

function checkVitestSupport(version: string, warnings: string[]): void {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) throw new Error(`Could not parse the installed Vitest version "${version}".`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < 3 || (major === 3 && minor < 2)) {
    throw new Error(`Vitest ${version} is not supported; polluter supports Vitest 3.2+, 4.x, and 5.x.`);
  }
  if (major > 5) {
    warnings.push(`Vitest ${version} is newer than the tested 5.x series; treat results with care.`);
  }
}

function statsFromJournal(journal: readonly ExperimentRecord[]): Manifest['stats'] {
  let runs = 0;
  let durationMs = 0;
  for (const experiment of journal) {
    for (const run of experiment.runs) {
      runs++;
      durationMs += run.durationMs;
    }
  }
  return { experiments: journal.length, runs, durationMs };
}

function writeReport(capsule: Capsule, manifest: Manifest, includeLogs = true): void {
  const html = renderReport(manifest, capsule.experiments, { reportDir: capsule.dir, includeLogs });
  writeFileSync(capsule.reportPath, html);
}

function formatDiffs(diffs: readonly FingerprintDifference[]): string {
  return diffs.map((d) => `${d.field}: ${String(d.recorded)} → ${String(d.current)}`).join('; ');
}

async function withSignalHandling<T>(
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<{ value: T; signalCode?: number }> {
  const controller = new AbortController();
  let signalCode: number | undefined;
  const onSignal = (signal: NodeJS.Signals): void => {
    const code = signal === 'SIGINT' ? 130 : 143;
    if (controller.signal.aborted) process.exit(code);
    signalCode = code;
    console.error(
      `\npolluter: ${signal} received; stopping the current run and saving completed evidence. Press Ctrl-C again to exit immediately.`,
    );
    controller.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const value = await fn(controller.signal);
    return { value, ...(signalCode !== undefined ? { signalCode } : {}) };
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

function exitCodeForOutcome(outcome: Outcome | 'running', signalCode?: number): number {
  if (outcome === 'error' || outcome === 'budget-exhausted') return 1;
  if (outcome === 'interrupted') return signalCode ?? 1;
  return 0;
}

function applyResult(manifest: Manifest, result: Awaited<ReturnType<Investigation['run']>>, journal: readonly ExperimentRecord[]): void {
  const { outcome, message, ...rest } = result;
  manifest.updatedAt = new Date().toISOString();
  manifest.status = outcome;
  manifest.message = message;
  manifest.result = rest;
  if (outcome === 'minimized' && result.victim && result.minimal) {
    manifest.sequence = [...result.minimal, result.victim];
    manifest.replay = `npx polluter replay .polluter/investigations/${manifest.id}`;
  } else {
    delete manifest.sequence;
    delete manifest.replay;
  }
  manifest.stats = statsFromJournal(journal);
}

function printSummary(manifest: Manifest, json: boolean): void {
  if (json) {
    console.log(
      JSON.stringify({
        id: manifest.id,
        status: manifest.status,
        message: manifest.message,
        sequence: manifest.sequence,
        victim: manifest.result?.victim,
        target: manifest.result?.target,
        orderSource: manifest.result?.orderSource,
        seed: manifest.result?.seed,
        verification: manifest.result?.verification,
        stats: manifest.stats,
        capsuleDir: `.polluter/investigations/${manifest.id}`,
        reportPath: `.polluter/investigations/${manifest.id}/report.html`,
        replay: manifest.replay,
        warnings: manifest.warnings,
      }),
    );
    return;
  }
  const lines: string[] = [''];
  if (manifest.status === 'minimized' && manifest.sequence) {
    lines.push(`Minimized: ${manifest.sequence.join(' → ')}`);
  } else {
    lines.push(`Outcome: ${manifest.status}`);
  }
  lines.push(`  ${manifest.message}`);
  lines.push(
    `  ${manifest.stats.runs} test run(s) in ${manifest.stats.experiments} experiment(s) · ${(manifest.stats.durationMs / 1000).toFixed(1)}s test time`,
  );
  lines.push(`  Capsule: .polluter/investigations/${manifest.id}`);
  lines.push(`  Report:  .polluter/investigations/${manifest.id}/report.html`);
  if (manifest.replay) lines.push(`  Replay:  ${manifest.replay}`);
  console.log(lines.join('\n'));
}

// ---------------------------------------------------------------------------
// investigate
// ---------------------------------------------------------------------------

async function startInvestigation(argv: string[], p: ParsedArgs): Promise<number> {
  const json = p.flags.has('json');
  const log = makeLogger(json);
  const root = resolveRoot(p);
  const config = resolveConfig(root, getValue(p, 'config'));
  const project = parseProjectList(p);
  const testNames = parseTestNames(p);

  const seedRaw = getValue(p, 'seed');
  const seed = seedRaw !== undefined ? parseIntOption('seed', seedRaw, 0, 0) : undefined;
  const orderRaw = getValue(p, 'order');
  const reverse = p.flags.has('reverse');
  const discover = p.flags.has('discover');
  const modeFlags = [
    orderRaw !== undefined ? '--order' : undefined,
    seed !== undefined ? '--seed' : undefined,
    reverse ? '--reverse' : undefined,
    discover ? '--discover' : undefined,
  ].filter((name): name is string => name !== undefined);
  if (modeFlags.length > 1) {
    if (orderRaw !== undefined && seed !== undefined && modeFlags.length === 2) {
      throw new UsageError('Use either --order or --seed, not both.');
    }
    if (discover && (orderRaw !== undefined || seed !== undefined) && !reverse) {
      throw new UsageError('--discover cannot be combined with --order or --seed.');
    }
    throw new UsageError(`Use only one of ${modeFlags.join(', ')}.`);
  }
  let orderFiles: string[] | undefined;
  if (orderRaw !== undefined) {
    if (orderRaw.trim() === '') throw new UsageError('Option --order requires a file.');
    orderFiles = readOrderFile(root, orderRaw);
    if (orderFiles.length === 0) throw new UsageError(`Order file is empty: ${orderRaw}`);
  }

  const noIsolate = p.flags.has('no-isolate');
  const isolate = noIsolate ? false : undefined;
  const discoverSeeds = parseIntOption('seeds', getValue(p, 'seeds'), 25, 1);
  const discoverStartSeed = parseIntOption('start-seed', getValue(p, 'start-seed'), 1, 0);
  const confirm = parseIntOption('confirm', getValue(p, 'confirm'), 3, 1);
  const probeRuns = parseIntOption('probe-runs', getValue(p, 'probe-runs'), 1, 1);
  const maxRuns = parseIntOption('max-runs', getValue(p, 'max-runs'), 300, 1);
  const maxCandidates = parseIntOption('max-candidates', getValue(p, 'max-candidates'), 8, 1);
  const maxTimeSeconds = parseNumberOption('max-time', getValue(p, 'max-time'));
  const maxTimeMs = maxTimeSeconds !== undefined ? secondsToMs(maxTimeSeconds, 0) : undefined;
  const timeoutSeconds = parseNumberOption('timeout', getValue(p, 'timeout'));
  const timeoutMs = secondsToMs(timeoutSeconds, 60);

  const victimRaw = getValue(p, 'victim');
  if (victimRaw !== undefined && victimRaw.trim() === '') throw new UsageError('Option --victim requires a test file.');
  const victim = victimRaw !== undefined ? normaliseTestPath(root, victimRaw) : undefined;

  const include = getValues(p, 'include').map((value) => {
    if (!value.trim()) throw new UsageError('Option --include requires a file or directory.');
    return normaliseTestPath(root, value) || '.';
  });
  const exclude = getValues(p, 'exclude').map((value) => {
    if (!value.trim()) throw new UsageError('Option --exclude requires a file or directory.');
    return normaliseTestPath(root, value) || '.';
  });
  log('Listing Vitest test files…');
  const lister = makeRunner({ root, config, project, isolate, timeoutMs });
  const suite = await lister.list();
  suite.files = selectFiles(suite.files, include, exclude);
  checkProjectInterleaving(suite, suite.files);
  const warnings: string[] = [];
  if (noIsolate) {
    warnings.push('File isolation was disabled via --no-isolate; findings may not reproduce under the project default config.');
  }
  checkVitestSupport(suite.vitestVersion, warnings);
  log(`Vitest ${suite.vitestVersion}: ${suite.files.length} test file(s).`);
  logActiveProjects(suite, suite.files, noIsolate, log);

  const id = newInvestigationId();
  const capsule = Capsule.create(root, id);
  const runner = makeRunner({ root, config, project, isolate, timeoutMs, logDir: capsule.logDir });
  const fingerprint = computeFingerprint({
    root,
    vitestVersion: suite.vitestVersion,
    configFile: suite.configFile,
    files: suite.files,
    isolateOverride: isolate,
  });
  const now = new Date().toISOString();

  const manifestOrder: Manifest['options']['order'] =
    orderRaw !== undefined
      ? { source: 'explicit', file: orderRaw }
      : seed !== undefined
        ? { source: 'seed', seed }
        : reverse
          ? { source: 'reverse' }
          : undefined;
  const manifestOptions: Manifest['options'] = {
    ...(include.length ? { include } : {}),
    ...(exclude.length ? { exclude } : {}),
    ...(noIsolate ? { isolate: false as const } : {}),
    confirm,
    probeRuns,
    maxRuns,
    timeoutMs,
    discover,
    discoverSeeds,
    discoverStartSeed,
    maxCandidates,
    ...(config !== undefined ? { config } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
    ...(victim !== undefined ? { victim } : {}),
    ...(testNames !== undefined ? { testNames } : {}),
    ...(manifestOrder !== undefined ? { order: manifestOrder } : {}),
  };
  const manifest: Manifest = {
    schemaVersion: SCHEMA_VERSION,
    tool: { name: 'polluter', version: VERSION },
    id,
    createdAt: now,
    updatedAt: now,
    status: 'running',
    message: 'Investigation created.',
    root,
    argv: [...argv],
    options: manifestOptions,
    suite: {
      vitestVersion: suite.vitestVersion,
      ...(suite.configFile !== undefined ? { configFile: suite.configFile } : {}),
      projects: suite.projects,
      fileCount: suite.files.length,
    },
    warnings,
    fingerprint,
    stats: { experiments: 0, runs: 0, durationMs: 0 },
  };
  capsule.writeManifest(manifest);
  setLatest(root, id);

  const investigationOrder: InvestigateOptions['order'] =
    manifestOrder?.source === 'seed'
      ? { source: 'seed', seed: manifestOrder.seed }
      : manifestOrder?.source === 'reverse'
        ? { source: 'reverse' }
        : manifestOrder?.source === 'explicit' && orderFiles
          ? { source: 'explicit', files: orderFiles }
          : undefined;
  const options: InvestigateOptions = {
    files: suite.files,
    ...(investigationOrder !== undefined ? { order: investigationOrder } : {}),
    discover,
    discoverSeeds,
    discoverStartSeed,
    confirm,
    probeRuns,
    maxRuns,
    maxCandidates,
    ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
    ...(victim !== undefined ? { victim } : {}),
    ...(testNames !== undefined ? { testNames } : {}),
  };

  return runAndRecord(capsule, manifest, runner, options, json);
}

async function resumeInvestigation(p: ParsedArgs, resumeRef: string): Promise<number> {
  if (resumeRef.trim() === '') throw new UsageError('Option --resume requires an investigation id or capsule path.');
  const json = p.flags.has('json');
  const log = makeLogger(json);
  const allowedValues = new Set(['root', 'max-runs', 'max-time', 'timeout']);
  for (const name of p.values.keys()) {
    if (name !== 'resume' && !allowedValues.has(name)) throw new UsageError(`--${name} cannot be used with --resume.`);
  }
  for (const name of p.flags) {
    if (name !== 'json') throw new UsageError(`--${name} cannot be used with --resume.`);
  }

  const root = resolveRoot(p);
  const capsuleDir = resolveCapsuleDir(root, resumeRef);
  const capsule = new Capsule(capsuleDir);
  const manifest = capsule.readManifest();

  const resumable = manifest.status === 'running' || manifest.status === 'interrupted' || manifest.status === 'budget-exhausted' || manifest.status === 'error';
  if (!resumable) {
    if (json) {
      printSummary(manifest, true);
    } else {
      console.log(`Investigation ${manifest.id} is already complete (outcome: ${manifest.status}).`);
      console.log(`  ${manifest.message}`);
    }
    return exitCodeForOutcome(manifest.status);
  }

  const maxRunsRaw = getValue(p, 'max-runs');
  const maxRuns = maxRunsRaw !== undefined ? parseIntOption('max-runs', maxRunsRaw, manifest.options.maxRuns, 1) : manifest.options.maxRuns;
  const maxTimeSeconds = parseNumberOption('max-time', getValue(p, 'max-time'));
  const maxTimeMs = maxTimeSeconds !== undefined ? secondsToMs(maxTimeSeconds, 0) : manifest.options.maxTimeMs;
  const timeoutSeconds = parseNumberOption('timeout', getValue(p, 'timeout'));
  const timeoutMs = timeoutSeconds !== undefined ? secondsToMs(timeoutSeconds, 0) : manifest.options.timeoutMs;
  const isolate = manifest.options.isolate;

  log(`Resuming ${manifest.id}…`);
  const lister = makeRunner({
    root,
    config: manifest.options.config,
    project: manifest.options.project,
    isolate,
    timeoutMs,
  });
  const suite = await lister.list();
  suite.files = selectFiles(suite.files, manifest.options.include, manifest.options.exclude);
  checkProjectInterleaving(suite, suite.files);
  const warnings = [...manifest.warnings];
  checkVitestSupport(suite.vitestVersion, warnings);

  const fingerprint = computeFingerprint({
    root,
    vitestVersion: suite.vitestVersion,
    configFile: suite.configFile,
    files: suite.files,
    isolateOverride: isolate,
  });
  const diffs = compareFingerprints(manifest.fingerprint, fingerprint);
  const major = diffs.filter((d) => d.severity === 'major');
  if (major.length > 0) {
    throw new Error(
      `Cannot resume ${manifest.id}: the environment changed since it started (${formatDiffs(major)}). Start a new investigation instead.`,
    );
  }
  if (diffs.length > 0) warnings.push(`Resumed with minor environment changes: ${formatDiffs(diffs)}.`);
  if (manifest.root !== root) {
    warnings.push('Project root path changed since the investigation started; resumed at the current project root.');
  }

  let investigationOrder: InvestigateOptions['order'];
  const manifestOrder = manifest.options.order;
  if (manifestOrder?.source === 'seed') {
    investigationOrder = { source: 'seed', seed: manifestOrder.seed };
  } else if (manifestOrder?.source === 'reverse') {
    investigationOrder = { source: 'reverse' };
  } else if (manifestOrder?.source === 'explicit') {
    let files: string[] | undefined;
    if (manifestOrder.file) {
      files = readOrderFile(root, manifestOrder.file);
      if (files.length === 0) throw new UsageError(`Order file is empty: ${manifestOrder.file}`);
    } else if (manifest.result?.order) {
      files = [...manifest.result.order];
    }
    if (!files) throw new Error(`Investigation ${manifest.id} does not record its explicit order; cannot resume.`);
    investigationOrder = { source: 'explicit', files };
  }

  const options: InvestigateOptions = {
    files: suite.files,
    ...(investigationOrder !== undefined ? { order: investigationOrder } : {}),
    discover: manifest.options.discover,
    discoverSeeds: manifest.options.discoverSeeds,
    discoverStartSeed: manifest.options.discoverStartSeed,
    confirm: manifest.options.confirm,
    probeRuns: manifest.options.probeRuns,
    maxRuns,
    maxCandidates: manifest.options.maxCandidates,
    ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
    ...(manifest.options.victim !== undefined ? { victim: manifest.options.victim } : {}),
    ...(manifest.options.testNames !== undefined ? { testNames: manifest.options.testNames } : {}),
  };

  manifest.root = root;
  manifest.options = {
    ...manifest.options,
    maxRuns,
    timeoutMs,
    ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
  };
  manifest.suite = {
    vitestVersion: suite.vitestVersion,
    ...(suite.configFile !== undefined ? { configFile: suite.configFile } : {}),
    projects: suite.projects,
    fileCount: suite.files.length,
  };
  manifest.fingerprint = fingerprint;
  manifest.warnings = warnings;

  const runner = makeRunner({
    root,
    config: manifest.options.config,
    project: manifest.options.project,
    isolate,
    timeoutMs,
    logDir: capsule.logDir,
  });
  setLatest(root, manifest.id);
  return runAndRecord(capsule, manifest, runner, options, json);
}

async function runAndRecord(
  capsule: Capsule,
  manifest: Manifest,
  runner: VitestRunner,
  options: InvestigateOptions,
  json: boolean,
): Promise<number> {
  const log = makeLogger(json);
  manifest.status = 'running';
  manifest.message = 'Investigation running.';
  manifest.updatedAt = new Date().toISOString();
  manifest.stats = statsFromJournal(capsule.experiments);
  capsule.writeManifest(manifest);
  writeReport(capsule, manifest);

  try {
    const run = await withSignalHandling(async (signal) => {
      runner.setSignal(signal);
      const investigation = new Investigation(runner, capsule, options, {
        log,
        signal,
      });
      return investigation.run();
    });
    applyResult(manifest, run.value, capsule.experiments);
    capsule.writeManifest(manifest);
    writeReport(capsule, manifest);
    printSummary(manifest, json);
    return exitCodeForOutcome(run.value.outcome, run.signalCode);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    manifest.status = 'error';
    manifest.message = `Investigation failed: ${message}`;
    manifest.updatedAt = new Date().toISOString();
    manifest.stats = statsFromJournal(capsule.experiments);
    try {
      capsule.writeManifest(manifest);
      writeReport(capsule, manifest);
    } catch {
      // Preserve the original error.
    }
    console.error(`polluter: investigation ${manifest.id} failed: ${message}`);
    return 1;
  }
}

async function runInvestigate(argv: string[], p: ParsedArgs): Promise<number> {
  if (p.flags.has('help')) {
    console.log(INVESTIGATE_HELP);
    return 0;
  }
  expectPositionals(p, 0);
  const resumeRef = getValue(p, 'resume');
  if (resumeRef !== undefined) return resumeInvestigation(p, resumeRef);
  return startInvestigation(argv, p);
}

// ---------------------------------------------------------------------------
// replay
// ---------------------------------------------------------------------------

async function runReplay(p: ParsedArgs): Promise<number> {
  if (p.flags.has('help')) {
    console.log(REPLAY_HELP);
    return 0;
  }
  const json = p.flags.has('json');
  const log = makeLogger(json);
  expectPositionals(p, 1);
  const root = resolveRoot(p);
  const ref = p.positionals[0] ?? 'latest';
  const capsuleDir = resolveCapsuleDir(root, ref);
  const manifest = new Capsule(capsuleDir).readManifest();
  const sequence = manifest.sequence;
  const victim = manifest.result?.victim;
  const target = manifest.result?.target ?? [];
  if (!sequence || sequence.length === 0 || !victim || manifest.status !== 'minimized') {
    throw new Error(
      `Investigation ${manifest.id} has no verified minimal sequence (status: ${manifest.status}). Run "polluter investigate" to completion first.`,
    );
  }
  const times = parseIntOption('times', getValue(p, 'times'), 1, 1);
  const timeoutSeconds = parseNumberOption('timeout', getValue(p, 'timeout'));
  const timeoutMs = timeoutSeconds !== undefined ? secondsToMs(timeoutSeconds, 0) : manifest.options.timeoutMs;
  const isolate = manifest.options.isolate;

  const lister = makeRunner({
    root,
    config: manifest.options.config,
    project: manifest.options.project,
    isolate,
    timeoutMs,
  });
  const suite = await lister.list();
  suite.files = selectFiles(suite.files, manifest.options.include, manifest.options.exclude);
  const fingerprint = computeFingerprint({
    root,
    vitestVersion: suite.vitestVersion,
    configFile: suite.configFile,
    files: suite.files,
    isolateOverride: isolate,
  });
  const diffs = compareFingerprints(manifest.fingerprint, fingerprint);
  if (diffs.length > 0) {
    log(`Warning: current checkout differs from the recorded fingerprint: ${formatDiffs(diffs)}`);
  }

  log(`Replaying: ${sequence.join(' → ')} ×${times}`);
  const runner = makeRunner({
    root,
    config: manifest.options.config,
    project: manifest.options.project,
    isolate,
    timeoutMs,
  });
  const verdicts: Verdict[] = [];
  for (let i = 0; i < times; i++) {
    const observation = await runner.run(sequence, `replay-${i + 1}`);
    const classification = classify(observation, victim, target);
    verdicts.push(classification.verdict);
    const detail = classification.note
      ? ` — ${classification.note}`
      : classification.victimFailing.length > 0
        ? ` (failing: ${classification.victimFailing.join(', ')})`
        : '';
    log(`  ${i + 1}/${times}: ${classification.verdict}${detail}`);
  }

  const reproduced = verdicts.every((v) => v === 'expected-failure');
  const combined = combine(verdicts);
  if (json) {
    console.log(JSON.stringify({ id: manifest.id, reproduced, sequence, verdicts, combined }));
  } else if (reproduced) {
    console.log(`Reproduced: ${victim} failed as recorded in all ${times} replay run(s).`);
  } else {
    console.log(`Replay did not reproduce the recorded failure in every run (${verdicts.join(', ')}; combined: ${combined}).`);
  }
  return reproduced ? 0 : 1;
}

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------

async function runVerify(p: ParsedArgs): Promise<number> {
  if (p.flags.has('help')) {
    console.log(VERIFY_HELP);
    return 0;
  }
  const json = p.flags.has('json');
  const log = makeLogger(json);
  expectPositionals(p, 1);
  const root = resolveRoot(p);
  const ref = p.positionals[0] ?? 'latest';
  const capsuleDir = resolveCapsuleDir(root, ref);
  const manifest = new Capsule(capsuleDir).readManifest();
  const sequence = manifest.sequence;
  const victim = manifest.result?.victim;
  const target = manifest.result?.target ?? [];
  if (!sequence || sequence.length === 0 || !victim || manifest.status !== 'minimized') {
    throw new Error(
      `Investigation ${manifest.id} has no verified minimal sequence (status: ${manifest.status}). Run "polluter investigate" to completion first.`,
    );
  }
  const confirmRaw = getValue(p, 'confirm');
  const confirm = confirmRaw !== undefined ? parseIntOption('confirm', confirmRaw, manifest.options.confirm, 1) : manifest.options.confirm;
  const timeoutSeconds = parseNumberOption('timeout', getValue(p, 'timeout'));
  const timeoutMs = timeoutSeconds !== undefined ? secondsToMs(timeoutSeconds, 0) : manifest.options.timeoutMs;
  const force = p.flags.has('force');
  const isolate = manifest.options.isolate;

  const lister = makeRunner({
    root,
    config: manifest.options.config,
    project: manifest.options.project,
    isolate,
    timeoutMs,
  });
  const suite = await lister.list();
  suite.files = selectFiles(suite.files, manifest.options.include, manifest.options.exclude);
  const fingerprint = computeFingerprint({
    root,
    vitestVersion: suite.vitestVersion,
    configFile: suite.configFile,
    files: suite.files,
    isolateOverride: isolate,
  });
  const diffs = compareFingerprints(manifest.fingerprint, fingerprint);
  const major = diffs.filter((d) => d.severity === 'major');
  const compatible = major.length === 0;
  log(`Verifying ${manifest.id} against Vitest ${suite.vitestVersion} (${suite.files.length} test files)…`);
  if (diffs.length === 0) {
    log('Environment: matches the recorded fingerprint.');
  } else {
    log('Environment differences:');
    for (const d of diffs) {
      log(`  ${d.severity}: ${d.field}: recorded ${String(d.recorded)} → current ${String(d.current)}`);
    }
  }
  if (!compatible && !force) {
    const message = `Incompatible environment: ${major.map((d) => d.field).join(', ')} changed since the capsule was created. Not running verification; use --force to run checks anyway.`;
    if (json) {
      console.log(JSON.stringify({ id: manifest.id, verified: false, compatible: false, diffs, checks: [] }));
    } else {
      console.log(message);
    }
    return 1;
  }
  if (!compatible) {
    log('Warning: --force given; checks run in a different environment and do not promise reproduction.');
  } else if (diffs.length > 0) {
    log('Minor environment differences noted; running verification.');
  }

  const runner = makeRunner({
    root,
    config: manifest.options.config,
    project: manifest.options.project,
    isolate,
    timeoutMs,
  });
  let allOk = true;
  let checkNumber = 0;
  const checks: { label: string; files: string[]; verdicts: Verdict[]; ok: boolean }[] = [];
  const check = async (
    label: string,
    files: string[],
    expectation: 'pass' | 'expected-failure' | 'removal',
  ): Promise<void> => {
    const verdicts: Verdict[] = [];
    for (let i = 0; i < confirm; i++) {
      checkNumber++;
      const observation = await runner.run(files, `verify-${checkNumber}`);
      verdicts.push(classify(observation, victim, target).verdict);
    }
    const ok =
      expectation === 'removal'
        ? verdicts.every((v) => v === 'pass' || v === 'unexpected-failure')
        : verdicts.every((v) => v === expectation);
    if (!ok) allOk = false;
    checks.push({ label, files, verdicts, ok });
    const expectedText = expectation === 'removal' ? 'pass or unexpected-failure' : expectation;
    log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}: ${verdicts.join(', ')} (expected ${expectedText})`);
  };

  log(`Verification (${confirm} run(s) per check):`);
  await check(`victim alone (${victim})`, [victim], 'pass');
  await check(`polluters + victim (${sequence.join(' → ')})`, sequence, 'expected-failure');
  const polluters = sequence.slice(0, -1);
  for (const polluter of polluters) {
    await check(`without ${polluter}`, sequence.filter((f) => f !== polluter), 'removal');
  }
  if (json) {
    console.log(JSON.stringify({ id: manifest.id, verified: allOk, compatible, diffs, checks }));
  } else {
    console.log(
      allOk
        ? 'Verified: the minimal sequence reproduces and every listed polluter is required.'
        : 'Verification failed: at least one check did not meet its expected outcome.',
    );
  }
  return allOk ? 0 : 1;
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------

async function runExport(p: ParsedArgs): Promise<number> {
  if (p.flags.has('help')) {
    console.log(EXPORT_HELP);
    return 0;
  }
  const json = p.flags.has('json');
  expectPositionals(p, 1);
  const root = resolveRoot(p);
  const ref = p.positionals[0] ?? 'latest';
  const capsuleDir = resolveCapsuleDir(root, ref);
  const capsule = new Capsule(capsuleDir);
  const manifest = capsule.readManifest();
  const journal = capsule.experiments;
  const includeErrors = p.flags.has('include-errors');

  const outRaw = getValue(p, 'out');
  if (outRaw !== undefined && outRaw.trim() === '') throw new UsageError('Option --out requires a directory.');
  const outDir = outRaw !== undefined ? path.resolve(root, outRaw) : path.join(stateDir(root), 'exports', manifest.id);

  const sanitizeOptions = { root: manifest.root || root, includeErrors };
  const sanitizedManifest = sanitizeManifest(manifest, sanitizeOptions);
  const sanitizedJournal = sanitizeJournal(journal, sanitizeOptions);

  mkdirSync(outDir, { recursive: true });
  writeJsonAtomic(path.join(outDir, 'manifest.json'), sanitizedManifest);
  const lines = sanitizedJournal.map((record) => `${JSON.stringify(record)}\n`).join('');
  writeFileSync(path.join(outDir, 'journal.jsonl'), lines);
  const report = renderReport(sanitizedManifest, sanitizedJournal, { reportDir: outDir, includeLogs: false });
  writeFileSync(path.join(outDir, 'report.html'), report);

  const relative = path.relative(root, outDir);
  const shown = relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep).join('/') : outDir;
  if (json) {
    console.log(
      JSON.stringify({
        id: manifest.id,
        outDir: shown,
        includeErrors,
        redactions: sanitizedManifest.redactions ?? [],
      }),
    );
  } else {
    console.log(`Exported sanitised capsule ${manifest.id} to ${shown}`);
    console.log('  Files: manifest.json, journal.jsonl, report.html (raw runner logs are never included)');
    console.log(
      includeErrors
        ? '  Error messages: kept, with project and home paths redacted'
        : '  Error messages: removed (use --include-errors to keep them path-redacted)',
    );
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function dispatch(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    if (command === 'help' && rest.length > 0) {
      const topic = rest[0]!;
      const help = HELP_BY_COMMAND[topic];
      if (!help) throw new UsageError(`Unknown command "${topic}".`);
      if (rest.length > 1) throw new UsageError(`Unexpected argument "${rest[1]}".`);
      console.log(help);
      return 0;
    }
    if (rest.length > 0) throw new UsageError(`Unexpected argument "${rest[0]}".`);
    console.log(MAIN_HELP);
    return 0;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(VERSION);
    return 0;
  }
  switch (command) {
    case 'investigate':
      return runInvestigate(argv, parseArgs(rest, INVESTIGATE_SPEC));
    case 'replay':
      return runReplay(parseArgs(rest, REPLAY_SPEC));
    case 'verify':
      return runVerify(parseArgs(rest, VERIFY_SPEC));
    case 'export':
      return runExport(parseArgs(rest, EXPORT_SPEC));
    default:
      throw new UsageError(`Unknown command "${command}".`);
  }
}

export async function runCli(argv: string[]): Promise<number> {
  try {
    return await dispatch(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`polluter: ${e.message}`);
      console.error('Run "polluter help" for usage.');
      return 2;
    }
    console.error(`polluter: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

async function main(): Promise<void> {
  process.exitCode = await runCli(process.argv.slice(2));
}

void main();
