#!/usr/bin/env node
/**
 * Cross-version launch gate: runs real fixture investigations against Vitest
 * 3.2.x, 4.x, and 5.x. Each version is installed into a throwaway workspace;
 * fixture copies resolve that installation through a node_modules symlink.
 *
 * Usage: node scripts/cross-version.mjs [version ...]
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const cli = path.join(projectRoot, 'dist', 'cli', 'main.js');
const fixturesDir = path.join(projectRoot, 'test', 'fixtures');

const versions = process.argv.slice(2);
const defaultVersions = ['3.2.7', '4.1.12', '5.1.2'];
const targets = versions.length > 0 ? versions : defaultVersions;

if (!process.env.POLLUTER_SKIP_BUILD) {
  run(process.execPath, [path.join(projectRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], projectRoot);
}

const cases = [
  { fixture: 'globals', sequence: ['01-polluter.test.ts', 'zz-victim.test.ts'] },
  { fixture: 'module-state', sequence: ['src/01-mutate.test.ts', 'src/zz-victim.test.ts'] },
  { fixture: 'env', sequence: ['01-set-env.test.ts', 'zz-victim.test.ts'] },
  { fixture: 'fs', sequence: ['01-write.test.ts', 'zz-victim.test.ts'] },
  { fixture: 'reverse', args: ['--discover', '--seeds', '40'], sequence: ['zz-polluter.test.ts', 'aa-victim.test.ts'] },
  { fixture: 'isolated-globals', args: ['--no-isolate'], sequence: ['01-polluter.test.ts', 'zz-victim.test.ts'] },
];

let failures = 0;
for (const version of targets) {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), `polluter-cross-${version}-`)));
  const installDir = path.join(base, 'install');
  mkdirSync(installDir, { recursive: true });
  writeFileSync(
    path.join(installDir, 'package.json'),
    JSON.stringify({ name: 'polluter-cross-install', private: true, dependencies: { vitest: version } }, null, 2),
  );
  console.log(`\n=== Vitest ${version} ===`);
  try {
    // Needs npm 11+ (Node 24+): npm 10.9 crashes in arborist while resolving
    // Vitest 4.x peer graphs ("Cannot read properties of null (reading
    // 'edgesOut')"). Registry hiccups are transient, so retry before failing.
    runWithRetries('npm', ['install', '--no-audit', '--no-fund', '--prefix', installDir], installDir, 300_000, 3);
    const installed = JSON.parse(readFileSync(path.join(installDir, 'node_modules', 'vitest', 'package.json'), 'utf8'));
    console.log(`installed vitest ${installed.version}`);
    const nodeModules = path.join(installDir, 'node_modules');

    const makeWorkspace = (fixture) => {
      const root = path.join(base, fixture);
      cpSync(path.join(fixturesDir, fixture), root, { recursive: true });
      symlinkSync(nodeModules, path.join(root, 'node_modules'), 'dir');
      return root;
    };

    for (const testCase of cases) {
      const root = makeWorkspace(testCase.fixture);
      const result = spawnSync(
        process.execPath,
        [cli, 'investigate', '--root', root, '--confirm', '2', ...(testCase.args ?? [])],
        { encoding: 'utf8', timeout: 180_000, cwd: projectRoot },
      );
      const manifest = readManifest(root);
      const ok =
        result.status === 0 &&
        manifest.status === 'minimized' &&
        JSON.stringify(manifest.sequence) === JSON.stringify(testCase.sequence);
      console.log(
        `  ${ok ? 'PASS' : 'FAIL'}  ${testCase.fixture}: Vitest ${manifest.suite?.vitestVersion ?? '?'} → ${manifest.status} ${JSON.stringify(manifest.sequence ?? null)}`,
      );
      if (!ok) {
        failures++;
        console.log(result.stdout);
        console.log(result.stderr);
      }
    }

    // Ordinary failure classification.
    const ordinaryRoot = makeWorkspace('ordinary');
    const ordinary = spawnSync(process.execPath, [cli, 'investigate', '--root', ordinaryRoot, '--confirm', '2'], {
      encoding: 'utf8',
      timeout: 180_000,
      cwd: projectRoot,
    });
    const ordinaryManifest = readManifest(ordinaryRoot);
    const ordinaryOk = ordinary.status === 0 && ordinaryManifest.status === 'ordinary-failure';
    console.log(`  ${ordinaryOk ? 'PASS' : 'FAIL'}  ordinary: → ${ordinaryManifest.status} (${ordinaryManifest.message})`);
    if (!ordinaryOk) {
      failures++;
      console.log(ordinary.stdout);
      console.log(ordinary.stderr);
    }

    // Early import failure must not be reported as an order mismatch.
    const importErrRoot = makeWorkspace('import-error');
    const importErr = spawnSync(process.execPath, [cli, 'investigate', '--root', importErrRoot, '--confirm', '1'], {
      encoding: 'utf8',
      timeout: 180_000,
      cwd: projectRoot,
    });
    const importErrManifest = readManifest(importErrRoot);
    const importErrOk =
      importErr.status === 0 &&
      importErrManifest.status === 'ordinary-failure' &&
      !String(importErrManifest.message ?? '').includes('did not honour');
    console.log(`  ${importErrOk ? 'PASS' : 'FAIL'}  import-error: → ${importErrManifest.status}`);
    if (!importErrOk) {
      failures++;
      console.log(importErr.stdout);
      console.log(importErr.stderr);
    }

    // Replay + verify the globals capsule on this Vitest version.
    const globalsRoot = path.join(base, 'globals');
    const replay = spawnSync(process.execPath, [cli, 'replay', '--root', globalsRoot, 'latest'], {
      encoding: 'utf8',
      timeout: 180_000,
      cwd: projectRoot,
    });
    const verify = spawnSync(process.execPath, [cli, 'verify', '--root', globalsRoot, 'latest'], {
      encoding: 'utf8',
      timeout: 180_000,
      cwd: projectRoot,
    });
    const workflowOk = replay.status === 0 && verify.status === 0;
    console.log(`  ${workflowOk ? 'PASS' : 'FAIL'}  replay + verify (globals)`);
    if (!workflowOk) {
      failures++;
      console.log(replay.stdout, replay.stderr);
      console.log(verify.stdout, verify.stderr);
    }
  } catch (error) {
    failures++;
    console.log(`  FAIL  setup/run: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (!process.env.POLLUTER_KEEP_TMP) rmSync(base, { recursive: true, force: true });
    else console.log(`  kept workspace: ${base}`);
  }
}

console.log(`\n${failures === 0 ? 'All cross-version checks passed.' : `${failures} cross-version check(s) failed.`}`);
process.exitCode = failures === 0 ? 0 : 1;

function readManifest(root) {
  try {
    const id = readFileSync(path.join(root, '.polluter', 'latest'), 'utf8').trim();
    return JSON.parse(readFileSync(path.join(root, '.polluter', 'investigations', id, 'manifest.json'), 'utf8'));
  } catch {
    return {};
  }
}

function runWithRetries(command, args, cwd, timeout = 180_000, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      run(command, args, cwd, timeout);
      return;
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      console.log(`  attempt ${attempt}/${attempts} failed; retrying in ${attempt * 2}s…`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 2_000);
    }
  }
  throw lastError;
}

function run(command, args, cwd, timeout = 180_000) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${String(result.status)}):\n${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    );
  }
}
