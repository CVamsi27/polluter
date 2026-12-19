/**
 * Per-probe driver. Runs in a fresh Node process with cwd = project root,
 * loads the *project's* Vitest, executes exactly the requested files in the
 * requested order, and writes a JSON result. Usage: node driver.js <request.json>
 *
 * Deliberately untyped against Vitest: it must work with whichever supported
 * Vitest version the project has installed.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DriverModule, DriverRequest, ListResult, RunResult } from './protocol.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

const MAX_ERROR_CHARS = 4000;

function formatError(e: any): string {
  if (e == null) return String(e);
  if (typeof e === 'string') return e.slice(0, MAX_ERROR_CHARS);
  const name = e.name && e.name !== 'Error' ? `${e.name}: ` : '';
  const message = e.message ?? String(e);
  const stack = typeof e.stack === 'string' ? e.stack.split('\n').slice(1, 6).join('\n') : '';
  return `${name}${message}${stack ? `\n${stack}` : ''}`.slice(0, MAX_ERROR_CHARS);
}

function resolveVitest(root: string): { nodeEntry: string; version: string } {
  const req = createRequire(path.join(root, 'package.json'));
  let pkgPath: string;
  try {
    pkgPath = req.resolve('vitest/package.json');
  } catch {
    throw new Error(`Could not resolve "vitest" from ${root}. Install Vitest in the project first.`);
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string };
  return { nodeEntry: path.join(path.dirname(pkgPath), 'dist', 'node.js'), version: pkg.version };
}

function major(version: string): number {
  return Number.parseInt(version.split('.')[0] ?? '0', 10);
}

async function create(vitestNode: any, version: string, options: Record<string, unknown>): Promise<any> {
  // Vitest 5 deprecated the leading `mode` argument.
  const vitest =
    major(version) >= 5
      ? await vitestNode.createVitest(options, {}, { stdout: process.stdout, stderr: process.stderr })
      : await vitestNode.createVitest('test', options, {}, { stdout: process.stdout, stderr: process.stderr });
  return vitest;
}

function resolveProjectIsolate(config: any): boolean | undefined {
  if (typeof config?.isolate === 'boolean') return config.isolate;
  const poolOptions = config?.poolOptions;
  if (!poolOptions || typeof poolOptions !== 'object') return undefined;
  const candidates = [config?.pool, 'forks', 'threads'];
  for (const pool of candidates) {
    if (typeof pool === 'string' && typeof poolOptions[pool]?.isolate === 'boolean') {
      return poolOptions[pool].isolate;
    }
  }
  return undefined;
}

function projectInfo(vitest: any): { name: string; isolate?: boolean; pool?: string; groupOrder?: number }[] {
  const projects: any[] = Array.isArray(vitest.projects) ? vitest.projects : [];
  return projects.map((p) => ({
    name: String(p.name ?? ''),
    isolate: resolveProjectIsolate(p.config),
    pool: typeof p.config?.pool === 'string' ? p.config.pool : undefined,
    groupOrder: typeof p.config?.sequence?.groupOrder === 'number' ? p.config.sequence.groupOrder : 0,
  }));
}

function baseOptions(request: DriverRequest): Record<string, unknown> {
  const options: Record<string, unknown> = {
    root: request.root,
    watch: false,
    run: true,
    passWithNoTests: true,
    coverage: { enabled: false },
  };
  if (request.config) options.config = request.config;
  if (request.project && request.project.length > 0) options.project = request.project;
  if (request.isolate === false) options.isolate = false;
  return options;
}

async function list(request: DriverRequest & { mode: 'list' }): Promise<ListResult> {
  const { nodeEntry, version } = resolveVitest(request.root);
  try {
    const vitestNode = await import(pathToFileURL(nodeEntry).href);
    const vitest = await create(vitestNode, version, { ...baseOptions(request), reporters: [] });
    try {
      const specs: any[] = await vitest.globTestSpecifications();
      const configFile: string | undefined = vitest.vite?.config?.configFile ?? vitest.server?.config?.configFile ?? undefined;
      return {
        ok: true,
        mode: 'list',
        vitestVersion: version,
        configFile: configFile || undefined,
        projects: projectInfo(vitest),
        files: specs.map((s) => ({ moduleId: String(s.moduleId), project: String(s.project?.name ?? '') })),
      };
    } finally {
      await vitest.close();
    }
  } catch (e) {
    return { ok: false, mode: 'list', vitestVersion: version, error: formatError(e) };
  }
}

async function run(request: DriverRequest & { mode: 'run' }): Promise<RunResult> {
  const { nodeEntry, version } = resolveVitest(request.root);
  try {
    const vitestNode = await import(pathToFileURL(nodeEntry).href);
    const rank = new Map(request.files.map((f, i) => [f, i] as const));
    const sortedOrder: string[] = [];
    const actualOrder: string[] = [];

    class OrderedSequencer extends vitestNode.BaseSequencer {
      async sort(specs: any[]): Promise<any[]> {
        const sorted = [...specs].sort(
          (a, b) => (rank.get(a.moduleId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.moduleId) ?? Number.MAX_SAFE_INTEGER),
        );
        sortedOrder.push(...sorted.map((s) => String(s.moduleId)));
        return sorted;
      }
      async shard(specs: any[]): Promise<any[]> {
        return specs;
      }
    }

    const seen = new Set<string>();
    const record = (testModule: any) => {
      const id = String(testModule?.moduleId ?? '');
      if (id && !seen.has(id)) {
        seen.add(id);
        actualOrder.push(id);
      }
    };
    const recorder = {
      onTestModuleStart: record,
      onTestModuleEnd: record,
      // Vitest 3.2 emits neither start nor end for modules that fail during import.
      onTestModuleCollected(testModule: any) {
        if (testModule?.state?.() === 'failed') record(testModule);
      },
    };

    const vitest = await create(vitestNode, version, {
      ...baseOptions(request),
      fileParallelism: false,
      maxWorkers: 1,
      retry: 0,
      bail: 0,
      cache: false,
      sequence: { shuffle: false, concurrent: false, sequencer: OrderedSequencer },
      reporters: [recorder, 'default'],
    });

    try {
      // Initialises reporters (onInit) without running anything.
      if (typeof vitest.init === 'function') await vitest.init();
      const all: any[] = await vitest.globTestSpecifications();
      const byId = new Map<string, any[]>();
      for (const spec of all) {
        const list = byId.get(spec.moduleId) ?? [];
        list.push(spec);
        byId.set(spec.moduleId, list);
      }
      const specs: any[] = [];
      for (const file of request.files) {
        const matches = byId.get(file);
        if (!matches || matches.length === 0) {
          return { ok: false, mode: 'run', vitestVersion: version, error: `Test file is not part of the Vitest suite: ${file}` };
        }
        if (matches.length > 1) {
          return {
            ok: false,
            mode: 'run',
            vitestVersion: version,
            error: `Test file belongs to multiple Vitest projects (${matches.map((m) => m.project?.name).join(', ')}): ${file}. Pass --project.`,
          };
        }
        specs.push(matches[0]);
      }

      const result = await vitest.runTestSpecifications(specs, false);
      const modules: DriverModule[] = (result.testModules as any[]).map((m) => {
        const tests: DriverModule['tests'] = [];
        for (const t of m.children.allTests()) {
          const r = t.result();
          tests.push({
            name: String(t.fullName),
            state: r.state,
            errors: (r.errors ?? []).map(formatError),
          });
        }
        let durationMs: number | undefined;
        try {
          durationMs = m.diagnostic?.().duration;
        } catch {
          durationMs = undefined;
        }
        return {
          moduleId: String(m.moduleId),
          project: String(m.project?.name ?? ''),
          state: m.state(),
          tests,
          moduleErrors: (m.errors?.() ?? []).map(formatError),
          durationMs,
        };
      });
      return {
        ok: true,
        mode: 'run',
        vitestVersion: version,
        sortedOrder,
        actualOrder,
        modules,
        unhandledErrors: (result.unhandledErrors ?? []).map(formatError),
      };
    } finally {
      await vitest.close();
    }
  } catch (e) {
    return { ok: false, mode: 'run', vitestVersion: version, error: formatError(e) };
  }
}

async function main(): Promise<void> {
  const requestPath = process.argv[2];
  if (!requestPath) {
    console.error('usage: driver.js <request.json>');
    process.exit(2);
  }
  const request = JSON.parse(readFileSync(requestPath, 'utf8')) as DriverRequest;
  let result: ListResult | RunResult;
  try {
    result = request.mode === 'list' ? await list(request) : await run(request);
  } catch (e) {
    result = { ok: false, mode: request.mode, error: formatError(e) } as ListResult | RunResult;
  }
  writeFileSync(request.resultPath, JSON.stringify(result));
  // Vitest may leave handles open (servers, workers); the result is written.
  process.exit(0);
}

void main();
