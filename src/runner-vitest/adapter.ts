import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModuleOutcome, RunObservation, SequenceRunner } from '../core/types.js';
import type { DriverRequest, ListResult, RunResult } from './protocol.js';

export interface VitestRunnerOptions {
  root: string;
  config?: string;
  /** Vitest project names to include. */
  project?: string[];
  /** Override file isolation when set to false. */
  isolate?: boolean;
  /** Per-probe timeout. */
  timeoutMs: number;
  /** Directory for raw per-run logs; omitted = logs discarded. */
  logDir?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface SuiteInfo {
  vitestVersion: string;
  configFile?: string;
  projects: { name: string; isolate?: boolean; pool?: string; groupOrder?: number }[];
  files: string[];
  fileProjects: Record<string, string>;
}

const DRIVER = fileURLToPath(new URL('./driver.js', import.meta.url));

export function toRelative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

export function toAbsolute(root: string, file: string): string {
  return path.resolve(root, ...file.split('/'));
}

export class VitestRunner implements SequenceRunner {
  private readonly root: string;
  private signal: AbortSignal | undefined;

  constructor(private readonly options: VitestRunnerOptions) {
    try {
      this.root = realpathSync(options.root);
    } catch {
      this.root = path.resolve(options.root);
    }
    this.signal = options.signal;
  }

  /** Wire (or replace) the abort signal that kills the active probe. */
  setSignal(signal: AbortSignal | undefined): void {
    this.signal = signal;
  }

  async list(): Promise<SuiteInfo> {
    const { result, durationMs, logFile } = await this.invoke<ListResult>({ mode: 'list' }, 'list');
    if (!result) throw new Error(`Could not list Vitest test files (no result after ${Math.round(durationMs)}ms).${logHint(logFile)}`);
    if (!result.ok) throw new Error(`Could not list Vitest test files: ${result.error}`);
    const ids = result.files.map((f) => f.moduleId);
    const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (duplicates.length > 0) {
      throw new Error(
        `These test files belong to more than one Vitest project; choose one with --project: ${[...new Set(duplicates)]
          .map((d) => toRelative(this.root, d))
          .join(', ')}`,
      );
    }
    const fileProjects: Record<string, string> = {};
    const files: string[] = [];
    for (const file of result.files) {
      const rel = toRelative(this.root, file.moduleId);
      files.push(rel);
      fileProjects[rel] = file.project;
    }
    return {
      vitestVersion: result.vitestVersion,
      configFile: result.configFile,
      projects: result.projects,
      files,
      fileProjects,
    };
  }

  async run(files: string[], label: string): Promise<RunObservation> {
    const absolute = files.map((f) => toAbsolute(this.root, f));
    const { result, durationMs, timedOut, interrupted, logFile, exitDetail } = await this.invoke<RunResult>(
      { mode: 'run', files: absolute },
      label,
    );
    if (timedOut) return { kind: 'timeout', message: `Run exceeded ${this.options.timeoutMs}ms and was killed.`, durationMs, logFile };
    if (interrupted) return { kind: 'runner-error', message: 'Interrupted.', durationMs, logFile };
    if (!result) return { kind: 'runner-error', message: `Runner exited without a result (${exitDetail}).${logHint(logFile)}`, durationMs, logFile };
    if (!result.ok) return { kind: 'runner-error', message: result.error, durationMs, logFile };

    const root = this.root;
    if (result.sortedOrder.length === 0 && result.unhandledErrors.length > 0) {
      return {
        kind: 'runner-error',
        message: `Vitest failed before running tests: ${result.unhandledErrors[0]}`,
        durationMs,
        logFile,
      };
    }
    const sorted = result.sortedOrder.map((f) => toRelative(root, f));
    if (sorted.join('\n') !== files.join('\n')) {
      return {
        kind: 'runner-error',
        message: `Vitest did not accept the requested order (sequencer produced ${sorted.join(' → ')}).`,
        durationMs,
        logFile,
      };
    }
    const modules: ModuleOutcome[] = result.modules.map((m) => ({
      file: toRelative(root, m.moduleId),
      state: m.state,
      tests: m.tests,
      moduleErrors: m.moduleErrors,
      durationMs: m.durationMs,
    }));
    return {
      kind: 'completed',
      requestedOrder: files,
      actualOrder: result.actualOrder.map((f) => toRelative(root, f)),
      modules,
      unhandledErrors: result.unhandledErrors,
      durationMs,
      logFile,
    };
  }

  private invoke<T>(
    partial: { mode: 'list' } | { mode: 'run'; files: string[] },
    label: string,
  ): Promise<{ result?: T; durationMs: number; timedOut: boolean; interrupted: boolean; logFile?: string; exitDetail: string }> {
    const o = this.options;
    const work = mkdtempSync(path.join(tmpdir(), 'polluter-'));
    const resultPath = path.join(work, 'result.json');
    const request = {
      ...partial,
      root: this.root,
      config: o.config,
      project: o.project,
      ...(o.isolate !== undefined ? { isolate: o.isolate } : {}),
      resultPath,
    } as DriverRequest;
    const requestPath = path.join(work, 'request.json');
    writeFileSync(requestPath, JSON.stringify(request));

    let logFile: string | undefined;
    let logFd: number | 'ignore' = 'ignore';
    if (o.logDir) {
      mkdirSync(o.logDir, { recursive: true });
      logFile = path.join(o.logDir, `${label}.log`);
      logFd = openSync(logFile, 'w');
    }

    const started = performance.now();
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [DRIVER, requestPath], {
        cwd: this.root,
        env: { ...process.env, ...o.env, FORCE_COLOR: '0', POLLUTER: '1' },
        stdio: ['ignore', logFd, logFd],
        detached: process.platform !== 'win32',
      });
      let timedOut = false;
      let interrupted = false;
      let finished = false;
      const kill = () => killTree(child.pid);
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, o.timeoutMs);
      const signal = this.signal;
      const onAbort = () => {
        interrupted = true;
        kill();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();

      const done = (exitDetail: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (typeof logFd === 'number') closeSync(logFd);
        let result: T | undefined;
        try {
          result = JSON.parse(readFileSync(resultPath, 'utf8')) as T;
        } catch {
          result = undefined;
        }
        rmSync(work, { recursive: true, force: true });
        resolve({ result, durationMs: performance.now() - started, timedOut, interrupted, logFile, exitDetail });
      };
      child.once('error', (e) => done(`spawn error: ${e.message}`));
      child.once('exit', (code, signal) => {
        // Make sure stray workers in the process group die with the driver.
        kill();
        done(signal ? `signal ${signal}` : `exit code ${code}`);
      });
    });
  }
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    // already gone
  }
}

function logHint(logFile: string | undefined): string {
  return logFile ? ` See ${logFile}` : '';
}
