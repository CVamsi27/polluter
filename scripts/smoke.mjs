#!/usr/bin/env node
/**
 * Package smoke test / README quickstart verification.
 *
 * Packs the package with npm, inspects the tarball contents, installs it into
 * a throwaway copy of the `reverse` fixture alongside Vitest, then runs the
 * README quickstart commands verbatim with `npx polluter`.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixtureDir = path.join(projectRoot, 'test', 'fixtures', 'reverse');
const vitestVersion = process.env.POLLUTER_SMOKE_VITEST ?? '5.1.2';
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'polluter-smoke-')));

try {
  console.log('Packing tarball…');
  const packOut = run('npm', ['pack', '--json', '--pack-destination', base], projectRoot, 180_000);
  const pack = JSON.parse(packOut.stdout)[0];
  const tarball = path.join(base, pack.filename);
  const files = pack.files.map((f) => f.path);
  const required = ['dist/cli/main.js', 'README.md', 'LICENSE', 'docs/spec.md', 'package.json'];
  for (const file of required) {
    assert(files.includes(file), `tarball is missing ${file}`);
  }
  for (const file of files) {
    assert(!file.startsWith('src/') && !file.startsWith('test/') && !file.startsWith('scripts/'), `tarball unexpectedly contains ${file}`);
  }
  assert(existsSync(tarball), 'tarball was not created');
  console.log(`Tarball ${pack.filename}: ${files.length} files, ${Math.round(pack.size / 1024)} kB`);

  const project = path.join(base, 'project');
  cpSync(fixtureDir, project, { recursive: true });
  writeFileSync(path.join(project, 'ci-order.txt'), '# order from CI\nzz-polluter.test.ts\naa-victim.test.ts\n');
  console.log(`Installing tarball + vitest@${vitestVersion} into temp project…`);
  const install = run(
    'npm',
    ['install', '--no-audit', '--no-fund', '--silent', tarball, `vitest@${vitestVersion}`],
    project,
    300_000,
  );
  if (install.stderr.trim()) console.log(install.stderr.trim());

  const commands = [
    ['--version'],
    ['investigate', '--discover'],
    ['investigate', '--seed', '184302'],
    ['investigate', '--order', 'ci-order.txt'],
    ['replay', '.polluter/latest'],
    ['verify', '.polluter/latest'],
    ['export', '.polluter/latest', '--sanitize'],
  ];

  for (const args of commands) {
    const result = spawnSync('npx', ['polluter', ...args], {
      cwd: project,
      encoding: 'utf8',
      timeout: 240_000,
      // Keep npx offline: the package is already installed locally.
      env: { ...process.env, npm_config_update_notifier: 'false' },
    });
    if (result.error) throw result.error;
    console.log(`$ npx polluter ${args.join(' ')} → exit ${String(result.status)}`);
    if (result.status !== 0) {
      console.log(result.stdout);
      console.log(result.stderr);
      throw new Error(`command failed: npx polluter ${args.join(' ')}`);
    }
    if (args[0] === 'investigate') {
      const manifest = readLatest(project);
      assert(manifest.status === 'minimized', `expected minimized, got ${manifest.status}: ${manifest.message}`);
      assert(
        JSON.stringify(manifest.sequence) === JSON.stringify(['zz-polluter.test.ts', 'aa-victim.test.ts']),
        `unexpected sequence ${JSON.stringify(manifest.sequence)}`,
      );
      const text = `${result.stdout}\n${result.stderr}`;
      assert(text.includes('Minimized: zz-polluter.test.ts → aa-victim.test.ts'), 'missing minimized summary');
    }
  }

  const manifest = readLatest(project);
  const exportDir = path.join(project, '.polluter', 'exports', manifest.id);
  for (const file of ['manifest.json', 'journal.jsonl', 'report.html']) {
    assert(existsSync(path.join(exportDir, file)), `export missing ${file}`);
    const text = readFileSync(path.join(exportDir, file), 'utf8');
    assert(!text.includes(project), `${file} leaks the absolute project path`);
  }
  assert(!existsSync(path.join(exportDir, 'logs')), 'export must not include raw logs');
  const exported = JSON.parse(readFileSync(path.join(exportDir, 'manifest.json'), 'utf8'));
  assert(exported.root === '<root>', 'exported root was not redacted');
  assert(Array.isArray(exported.redactions) && exported.redactions.length > 0, 'export has no redactions list');

  console.log('Package smoke test passed: README quickstart commands verified verbatim.');
} finally {
  if (process.env.POLLUTER_KEEP_TMP) console.log(`kept smoke workspace: ${base}`);
  else rmSync(base, { recursive: true, force: true });
}

function readLatest(root) {
  const id = readFileSync(path.join(root, '.polluter', 'latest'), 'utf8').trim();
  return JSON.parse(readFileSync(path.join(root, '.polluter', 'investigations', id, 'manifest.json'), 'utf8'));
}

function run(command, args, cwd, timeout) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${String(result.status)}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
