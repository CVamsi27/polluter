import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Manifest } from '../../src/capsule/capsule.js';
import {
  capsuleDir,
  cliPath,
  createWorkspace,
  expectCli,
  expectMinimized,
  readLatest,
  runCli,
  type Workspace,
} from './helpers.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function workspace(fixture: string): Workspace {
  const ws = createWorkspace(fixture);
  cleanups.push(ws.cleanup);
  return ws;
}

function investigate(ws: Workspace, extra: string[] = []): Manifest {
  const result = runCli(['investigate', '--root', ws.root, '--confirm', '2', ...extra]);
  expectCli(result, 0);
  return readLatest(ws.root);
}

describe('capsule workflow', () => {
  it(
    'replays, verifies, and rejects an incompatible environment',
    () => {
      const ws = workspace('globals');
      const manifest = investigate(ws);
      expectMinimized(manifest, ['01-polluter.test.ts', 'zz-victim.test.ts']);
      expect(manifest.options.confirm).toBe(2);
      const dir = capsuleDir(ws.root, manifest.id);

      const replay = runCli(['replay', '--root', ws.root, 'latest', '--times', '2']);
      expectCli(replay, 0);
      expect(replay.stdout).toContain('Replaying: 01-polluter.test.ts → zz-victim.test.ts ×2');
      expect(replay.stdout).toContain('2/2: expected-failure');
      expect(replay.stdout).toContain('Reproduced: zz-victim.test.ts failed as recorded in all 2 replay run(s).');
      // Replay never mutates the capsule journal.
      expect(readFileSync(path.join(dir, 'journal.jsonl'), 'utf8')).not.toMatch(/replay/);
      expect(readLatest(ws.root)).toEqual(manifest);

      const verify = runCli(['verify', '--root', ws.root, 'latest']);
      expectCli(verify, 0);
      expect(verify.stdout).toContain('Environment: matches the recorded fingerprint.');
      expect(verify.stdout).toContain('Verification (2 run(s) per check):');
      expect(verify.stdout).toContain('PASS  victim alone (zz-victim.test.ts): pass, pass (expected pass)');
      expect(verify.stdout).toContain(
        'PASS  polluters + victim (01-polluter.test.ts → zz-victim.test.ts): expected-failure, expected-failure (expected expected-failure)',
      );
      expect(verify.stdout).toContain('PASS  without 01-polluter.test.ts: pass, pass');
      expect(verify.stdout).toContain('Verified: the minimal sequence reproduces and every listed polluter is required.');

      // Change the lockfile only: enough to change the recorded fingerprint.
      writeFileSync(path.join(ws.root, 'package-lock.json'), '{"lockfileVersion":3}\n');

      const replayDifferent = runCli(['replay', '--root', ws.root, 'latest', '--times', '1']);
      expectCli(replayDifferent, 0);
      expect(replayDifferent.stdout).toContain('Warning: current checkout differs from the recorded fingerprint');

      const blocked = runCli(['verify', '--root', ws.root, 'latest']);
      expectCli(blocked, 1);
      expect(blocked.stdout).toContain('Environment differences:');
      expect(blocked.stdout).toContain('Incompatible environment:');
      expect(blocked.stdout).toContain('packageManager');
      expect(blocked.stdout).not.toContain('Verification (');
      expect(blocked.stdout).not.toContain('Verified:');

      // --force runs the checks but still reports the mismatch.
      const forced = runCli(['verify', '--root', ws.root, 'latest', '--force', '--confirm', '1']);
      expectCli(forced, 0);
      expect(forced.stdout).toContain('Warning: --force given; checks run in a different environment');
      expect(forced.stdout).toContain('Verified:');
      expect(forced.stdout).toContain('Verification (1 run(s) per check):');
    },
    180_000,
  );

  it(
    'resumes a budget-exhausted investigation from its journal',
    () => {
      const ws = workspace('globals');
      const first = runCli(['investigate', '--root', ws.root, '--confirm', '1', '--max-runs', '2']);
      expectCli(first, 1);
      const stopped = readLatest(ws.root);
      expect(stopped.status).toBe('budget-exhausted');
      expect(stopped.message).toContain('Run budget of 2 test runs exhausted.');
      expect(stopped.sequence).toBeUndefined();
      expect(stopped.result?.orderSource).toBe('baseline');
      expect(stopped.result?.order).toEqual([
        '01-polluter.test.ts',
        '02-noise.test.ts',
        '03-noise.test.ts',
        'zz-victim.test.ts',
      ]);
      expect(stopped.result?.baselineFailures).toHaveProperty('zz-victim.test.ts');
      expect(stopped.result?.partial).toBeUndefined();
      expect(stopped.stats.runs).toBe(2);
      expect(stopped.stats.experiments).toBe(2);
      const journalBefore = readFileSync(path.join(capsuleDir(ws.root, stopped.id), 'journal.jsonl'), 'utf8').trim().split('\n');
      expect(journalBefore).toHaveLength(2);

      // Asking for more budget without --resume starts a fresh investigation.
      const fresh = runCli(['investigate', '--root', ws.root, '--confirm', '1', '--max-runs', '100']);
      expectCli(fresh, 0);
      expect(readLatest(ws.root).id).not.toBe(stopped.id);

      const resumed = runCli(['investigate', '--root', ws.root, '--resume', stopped.id, '--max-runs', '100']);
      expectCli(resumed, 0);
      expect(resumed.stdout).toContain(`Resuming ${stopped.id}…`);
      expect(resumed.stdout).toContain('(cached e0001)');
      const manifest = readLatest(ws.root);
      expect(manifest.id).toBe(stopped.id);
      expectMinimized(manifest, ['01-polluter.test.ts', 'zz-victim.test.ts']);
      expect(manifest.options.confirm).toBe(1);
      expect(manifest.options.maxRuns).toBe(100);
      expect(manifest.stats.experiments).toBeGreaterThan(2);

      // Completed investigations are not re-run.
      const already = runCli(['investigate', '--root', ws.root, '--resume', stopped.id]);
      expectCli(already, 0);
      expect(already.stdout).toContain(`Investigation ${stopped.id} is already complete (outcome: minimized).`);
    },
    180_000,
  );

  it(
    'exports a sanitised capsule with no absolute paths or logs',
    () => {
      const ws = workspace('globals');
      const manifest = investigate(ws, ['--max-runs', '300']);
      expectMinimized(manifest, ['01-polluter.test.ts', 'zz-victim.test.ts']);
      const dir = capsuleDir(ws.root, manifest.id);
      // Raw runner logs and private manifests contain the absolute project root.
      expect(readFileSync(path.join(dir, 'manifest.json'), 'utf8')).toContain(ws.root);
      expect(readFileSync(path.join(dir, 'journal.jsonl'), 'utf8')).toContain(ws.root);

      const result = runCli(['export', '--root', ws.root, 'latest']);
      expectCli(result, 0);
      expect(result.stdout).toContain(`Exported sanitised capsule ${manifest.id} to .polluter/exports/${manifest.id}`);
      expect(result.stdout).toContain('Error messages: removed');

      const out = path.join(ws.root, '.polluter', 'exports', manifest.id);
      expect(existsSync(path.join(out, 'manifest.json'))).toBe(true);
      expect(existsSync(path.join(out, 'journal.jsonl'))).toBe(true);
      expect(existsSync(path.join(out, 'report.html'))).toBe(true);
      expect(existsSync(path.join(out, 'logs'))).toBe(false);

      for (const file of ['manifest.json', 'journal.jsonl', 'report.html']) {
        const text = readFileSync(path.join(out, file), 'utf8');
        expect(text, file).not.toContain(ws.root);
        expect(text, file).not.toContain(path.dirname(ws.root));
      }
      const exported = JSON.parse(readFileSync(path.join(out, 'manifest.json'), 'utf8')) as Manifest;
      expect(exported.root).toBe('<root>');
      expect(exported.options.config).toBeUndefined();
      expect(exported.redactions?.some((r) => /absolute project paths replaced/i.test(r))).toBe(true);
      expect(exported.redactions?.some((r) => /Raw runner logs are not included/.test(r))).toBe(true);
      expect(exported.redactions?.some((r) => /Error messages were removed/.test(r))).toBe(true);
      expect(exported.sequence).toEqual(['01-polluter.test.ts', 'zz-victim.test.ts']);
      expect(exported.replay).toBe(`npx polluter replay .polluter/investigations/${manifest.id}`);

      const journalLines = readFileSync(path.join(out, 'journal.jsonl'), 'utf8').trim().split('\n');
      expect(journalLines.length).toBeGreaterThan(0);
      for (const line of journalLines) {
        const record = JSON.parse(line) as { runs: Record<string, unknown>[] };
        for (const run of record.runs) {
          expect(run).not.toHaveProperty('logFile');
          expect(run).not.toHaveProperty('victimErrors');
        }
      }
      const report = readFileSync(path.join(out, 'report.html'), 'utf8');
      expect(report).not.toContain('<script');
      expect(report).not.toContain('href="logs/');
      expect(report).toContain("default-src 'none'");

      // Keeping error messages still redacts paths and never includes logs.
      const withErrors = runCli([
        'export',
        '--root',
        ws.root,
        manifest.id,
        '--sanitize',
        '--include-errors',
        '--out',
        'shared/with-errors',
      ]);
      expectCli(withErrors, 0);
      expect(withErrors.stdout).toContain('Error messages: kept, with project and home paths redacted');
      const custom = path.join(ws.root, 'shared', 'with-errors');
      for (const file of ['manifest.json', 'journal.jsonl', 'report.html']) {
        const text = readFileSync(path.join(custom, file), 'utf8');
        expect(text, file).not.toContain(ws.root);
        expect(text, file).not.toContain(path.dirname(ws.root));
      }
      const keptJournal = readFileSync(path.join(custom, 'journal.jsonl'), 'utf8').trim().split('\n');
      const anyErrors = keptJournal.some((line) => /"victimErrors":/.test(line));
      expect(anyErrors).toBe(true);
      expect(keptJournal.some((line) => /"logFile":/.test(line))).toBe(false);
      const keptManifest = JSON.parse(readFileSync(path.join(custom, 'manifest.json'), 'utf8')) as Manifest;
      expect(keptManifest.redactions?.some((r) => /Error messages were kept/.test(r))).toBe(true);
    },
    180_000,
  );

  it(
    'kills the active probe on SIGINT and records an interrupted capsule',
    async () => {
      const ws = workspace('hanging');
      const child = spawn(process.execPath, [cliPath, 'investigate', '--root', ws.root, '--timeout', '60'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });
      const killFallback = setTimeout(() => child.kill('SIGKILL'), 20_000);

      try {
        // Wait until the baseline probe has actually started, then give the
        // driver child a moment to launch before interrupting.
        const deadline = Date.now() + 15_000;
        while (!stdout.includes('Baseline: running') && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(stdout).toContain('Baseline: running');
        await new Promise((resolve) => setTimeout(resolve, 600));

        const started = Date.now();
        child.kill('SIGINT');
        const exit = await exited;
        const elapsed = Date.now() - started;

        expect(exit.signal).toBeNull();
        expect(exit.code).toBe(130);
        // The hanging test sleeps for 60s; interruption must kill it promptly.
        expect(elapsed).toBeLessThan(10_000);
        expect(stderr).toContain('SIGINT received');
        const manifest = readLatest(ws.root);
        expect(manifest.status).toBe('interrupted');
        expect(manifest.message).toContain('Interrupted. Completed experiments were saved');
        expect(manifest.sequence).toBeUndefined();
        expect(existsSync(path.join(capsuleDir(ws.root, manifest.id), 'report.html'))).toBe(true);
        expect(readFileSync(path.join(capsuleDir(ws.root, manifest.id), 'report.html'), 'utf8')).toContain('interrupted');
      } finally {
        clearTimeout(killFallback);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    },
    60_000,
  );

  it(
    'rejects replay, verify, and export of an investigation without a minimal sequence',
    () => {
      const ws = workspace('ordinary');
      const result = runCli(['investigate', '--root', ws.root, '--confirm', '1']);
      expectCli(result, 0);
      const manifest = readLatest(ws.root);
      expect(manifest.status).toBe('ordinary-failure');

      for (const command of ['replay', 'verify']) {
        const blocked = runCli([command, '--root', ws.root, 'latest']);
        expectCli(blocked, 1);
        expect(blocked.stderr).toContain('has no verified minimal sequence (status: ordinary-failure)');
      }

      const exported = runCli(['export', '--root', ws.root, 'latest']);
      expectCli(exported, 0);
      const exportedManifest = JSON.parse(
        readFileSync(path.join(ws.root, '.polluter', 'exports', manifest.id, 'manifest.json'), 'utf8'),
      ) as Manifest;
      expect(exportedManifest.status).toBe('ordinary-failure');
      expect(exportedManifest.sequence).toBeUndefined();
    },
    120_000,
  );
});

it('preserves the selected files through resume and verification', () => {
  const ws = workspace('globals');
  const run = (...args: string[]) => runCli(['investigate', '--root', ws.root, ...args]);
  expectCli(run('--include', 'missing'), 2);
  expectCli(run('--include', './01-polluter.test.ts', '--include', 'zz-victim.test.ts',
    '--confirm', '1', '--max-runs', '1'), 1);
  expect(readLatest(ws.root).suite.fileCount).toBe(2);
  expectCli(run('--resume', 'latest', '--max-runs', '30'), 0);
  const manifest = readLatest(ws.root);
  expectMinimized(manifest, ['01-polluter.test.ts', 'zz-victim.test.ts']);
  expect(manifest.result?.order).toEqual(['01-polluter.test.ts', 'zz-victim.test.ts']);
  expectCli(runCli(['verify', '--root', ws.root, 'latest']), 0);
}, 60000);

it('preserves --exclude through resume and verification', () => {
  const ws = workspace('globals');
  const run = (...args: string[]) => runCli(['investigate', '--root', ws.root, ...args]);
  expectCli(run('--exclude', '02-noise.test.ts', '--exclude', '03-noise.test.ts', '--confirm', '1', '--max-runs', '1'), 1);
  expect(readLatest(ws.root).suite.fileCount).toBe(2);
  expect(readLatest(ws.root).options.exclude).toEqual(['02-noise.test.ts', '03-noise.test.ts']);
  expectCli(run('--resume', 'latest', '--max-runs', '30'), 0);
  const manifest = readLatest(ws.root);
  expectMinimized(manifest, ['01-polluter.test.ts', 'zz-victim.test.ts']);
  expect(manifest.result?.order).toEqual(['01-polluter.test.ts', 'zz-victim.test.ts']);
  expectCli(runCli(['verify', '--root', ws.root, 'latest']), 0);
}, 60000);

it('emits valid JSON on stdout for investigate, replay, verify, and export with --json', () => {
  const ws = workspace('globals');
  const inv = runCli(['investigate', '--root', ws.root, '--confirm', '1', '--json']);
  expectCli(inv, 0);
  const invJson = JSON.parse(inv.stdout) as { id: string; status: string; sequence: string[]; victim: string };
  expect(invJson.status).toBe('minimized');
  expect(invJson.sequence).toEqual(['01-polluter.test.ts', 'zz-victim.test.ts']);
  expect(invJson.victim).toBe('zz-victim.test.ts');
  expect(inv.stderr).toContain('Listing Vitest test files');

  const rep = runCli(['replay', '--root', ws.root, 'latest', '--times', '1', '--json']);
  expectCli(rep, 0);
  const repJson = JSON.parse(rep.stdout) as { id: string; reproduced: boolean; verdicts: string[]; combined: string };
  expect(repJson.id).toBe(invJson.id);
  expect(repJson.reproduced).toBe(true);
  expect(repJson.verdicts).toEqual(['expected-failure']);
  expect(repJson.combined).toBe('expected-failure');

  const ver = runCli(['verify', '--root', ws.root, 'latest', '--confirm', '1', '--json']);
  expectCli(ver, 0);
  const verJson = JSON.parse(ver.stdout) as { id: string; verified: boolean; compatible: boolean; checks: unknown[] };
  expect(verJson.id).toBe(invJson.id);
  expect(verJson.verified).toBe(true);
  expect(verJson.compatible).toBe(true);
  expect(verJson.checks.length).toBe(3);

  const exp = runCli(['export', '--root', ws.root, 'latest', '--json']);
  expectCli(exp, 0);
  const expJson = JSON.parse(exp.stdout) as { id: string; outDir: string; includeErrors: boolean; redactions: string[] };
  expect(expJson.id).toBe(invJson.id);
  expect(expJson.includeErrors).toBe(false);
  expect(expJson.redactions.length).toBeGreaterThan(0);
}, 120000);
