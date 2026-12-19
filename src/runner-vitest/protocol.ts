/** Messages exchanged between the polluter process and the per-probe driver. */

export interface DriverBaseRequest {
  root: string;
  /** Explicit config path, or undefined to let Vitest discover it. */
  config?: string;
  /** Vitest project names to include. */
  project?: string[];
  /** Override file isolation when set to false. */
  isolate?: boolean;
  resultPath: string;
}

export interface ListRequest extends DriverBaseRequest {
  mode: 'list';
}

export interface RunRequest extends DriverBaseRequest {
  mode: 'run';
  /** Absolute module ids in the exact order they must execute. */
  files: string[];
}

export type DriverRequest = ListRequest | RunRequest;

export interface DriverModule {
  moduleId: string;
  project: string;
  state: 'passed' | 'failed' | 'skipped' | 'pending' | 'queued';
  tests: { name: string; state: 'passed' | 'failed' | 'skipped' | 'pending'; errors: string[] }[];
  moduleErrors: string[];
  durationMs?: number;
}

export interface DriverProjectInfo {
  name: string;
  isolate?: boolean;
  pool?: string;
  groupOrder?: number;
}

export type ListResult =
  | {
      ok: true;
      mode: 'list';
      vitestVersion: string;
      configFile?: string;
      projects: DriverProjectInfo[];
      files: { moduleId: string; project: string }[];
    }
  | { ok: false; mode: 'list'; vitestVersion?: string; error: string };

export type RunResult =
  | {
      ok: true;
      mode: 'run';
      vitestVersion: string;
      sortedOrder: string[];
      actualOrder: string[];
      modules: DriverModule[];
      unhandledErrors: string[];
    }
  | { ok: false; mode: 'run'; vitestVersion?: string; error: string };
