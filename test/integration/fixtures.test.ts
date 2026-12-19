import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  capsuleDir,
  createWorkspace,
  expectCli,
  expectMinimized,
  readLatest,
  runCli,
  snapshotProject,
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

const POLLUTION_FIXTURES: { name: string; fixture: string; sequence: string[] }[] = [
  { name: 'globals', fixture: 'globals', sequence: ['01-polluter.test.ts', 'zz-victim.test.ts'] },
  { name: 'environment variable', fixture: 'env', sequence: ['01-set-env.test.ts', 'zz-victim.test.ts'] },
  { name: 'filesystem marker', fixture: 'fs', sequence: ['01-write.test.ts', 'zz-victim.test.ts'] },
  { name: 'shared module state', fixture: 'module-state', sequence: ['src/01-mutate.test.ts', 'src/zz-victim.test.ts'] },
];

describe('real Vitest fixtures', () => {
  for (const { name, fixture, sequence } of POLLUTION_FIXTURES) {
    it(
      `reduces ${name} pollution to the exact minimal sequence`,
      () => {
        const ws = workspace(fixture);
        const before = snapshotProject(ws.root);
        const result = runCli(['investigate', '--root', ws.root]);
        expectCli(result, 0);

        const manifest = readLatest(ws.root);
        expectMinimized(manifest, sequence);
        expect(manifest.options.order).toBeUndefined();
        expect(manifest.options.confirm).toBe(3);
        expect(manifest.result?.candidates).toEqual([{ file: sequence[sequence.length - 1], result: 'selected' }]);
        expect(manifest.sequence).toHaveLength(2);
        expect(manifest.replay).toBe(`npx polluter replay .polluter/investigations/${manifest.id}`);
        expect(manifest.fingerprint.vitest).toMatch(/^\d+\.\d+\.\d+/);
        expect(manifest.fingerprint.testFilesHash).toMatch(/^[0-9a-f]{16}$/);
        expect(manifest.root).toBe(ws.root);

        // Polluter must not modify any project file or test. (The fs fixture's
        // own tests deliberately leave a marker file behind as the "pollution".)
        if (fixture !== 'fs') expect(snapshotProject(ws.root)).toEqual(before);
        // Its private runner logs stay under the capsule.
        const logs = path.join(capsuleDir(ws.root, manifest.id), 'logs');
        expect(existsSync(logs)).toBe(true);
      },
      120_000,
    );
  }

  it(
    'reports an ordinary failure that also fails on its own',
    () => {
      const ws = workspace('ordinary');
      const result = runCli(['investigate', '--root', ws.root]);
      expectCli(result, 0);
      const manifest = readLatest(ws.root);
      expect(manifest.status).toBe('ordinary-failure');
      expect(manifest.message).toMatch(/ordinary failure/i);
      expect(manifest.sequence).toBeUndefined();
      expect(manifest.replay).toBeUndefined();
      expect(manifest.result?.candidates).toContainEqual(
        expect.objectContaining({ file: '02-ordinary-failure.test.ts', result: 'ordinary-failure' }),
      );
      expect(manifest.result?.baselineFailures).toHaveProperty('02-ordinary-failure.test.ts');
    },
    120_000,
  );

  it(
    'reports no-failure-found for a passing suite',
    () => {
      const ws = workspace('passing');
      const result = runCli(['investigate', '--root', ws.root]);
      expectCli(result, 0);
      const manifest = readLatest(ws.root);
      expect(manifest.status).toBe('no-failure-found');
      expect(manifest.sequence).toBeUndefined();
      expect(manifest.result?.baselineFailures).toEqual({});
    },
    120_000,
  );

  it(
    'discovers a failure that only appears in seeded orders',
    () => {
      const ws = workspace('reverse');
      const result = runCli(['investigate', '--root', ws.root, '--discover', '--seeds', '40']);
      expectCli(result, 0);
      const manifest = readLatest(ws.root);
      expectMinimized(manifest, ['zz-polluter.test.ts', 'aa-victim.test.ts']);
      expect(manifest.options.discover).toBe(true);
      expect(manifest.result?.orderSource).toBe('discover');
      expect(typeof manifest.result?.seed).toBe('number');
      expect(manifest.result?.baselineFailures).toEqual({});
      expect(manifest.result?.verification?.removals).toEqual([{ file: 'zz-polluter.test.ts', verdict: 'pass' }]);
    },
    120_000,
  );

  it(
    'accepts an exact --order file and narrows the target with --test',
    () => {
      const ws = workspace('reverse');
      const order = path.join(path.dirname(ws.root), 'ci-order.txt');
      writeFileSync(order, '# order from CI\nzz-polluter.test.ts\naa-victim.test.ts\n');
      const result = runCli([
        'investigate',
        '--root',
        ws.root,
        '--order',
        order,
        '--test',
        'expects a clean global',
        '--confirm',
        '1',
      ]);
      expectCli(result, 0);
      const manifest = readLatest(ws.root);
      expectMinimized(manifest, ['zz-polluter.test.ts', 'aa-victim.test.ts']);
      expect(manifest.options.order).toEqual({ source: 'explicit', file: order });
      expect(manifest.result?.target).toEqual(['reverse victim > expects a clean global']);
      expect(manifest.result?.order).toEqual(['zz-polluter.test.ts', 'aa-victim.test.ts']);
    },
    120_000,
  );

  it(
    'fails cleanly for a --victim file that is not in the suite',
    () => {
      const ws = workspace('globals');
      const result = runCli(['investigate', '--root', ws.root, '--victim', 'src/nope.test.ts']);
      expectCli(result, 1);
      const manifest = readLatest(ws.root);
      expect(manifest.status).toBe('error');
      expect(manifest.message).toMatch(/not a test file in this suite/);
    },
    120_000,
  );
});

describe('CLI validation and entry points', () => {
  it('prints help and version without touching a project', () => {
    const help = runCli(['--help']);
    expectCli(help, 0);
    expect(help.stdout).toContain('polluter investigate');
    expect(help.stdout).toContain('Exit codes: 0 = completed diagnosis');

    const version = runCli(['--version']);
    expectCli(version, 0);
    expect(version.stdout.trim()).toBe('0.1.0');

    const commandHelp = runCli(['help', 'investigate']);
    expectCli(commandHelp, 0);
    expect(commandHelp.stdout).toContain('--max-runs <n>');

    const unknown = runCli(['frobnicate']);
    expectCli(unknown, 2);
    expect(unknown.stderr).toContain('Unknown command "frobnicate".');
    expect(unknown.stderr).toContain('Run "polluter help" for usage.');
  });

  it('rejects conflicting or malformed options with exit code 2', () => {
    const seedAndOrder = runCli(['investigate', '--seed', '1', '--order', 'order.txt']);
    expectCli(seedAndOrder, 2);
    expect(seedAndOrder.stderr).toContain('Use either --order or --seed, not both.');

    const discoverAndSeed = runCli(['investigate', '--discover', '--seed', '1']);
    expectCli(discoverAndSeed, 2);
    expect(discoverAndSeed.stderr).toContain('--discover cannot be combined with --order or --seed.');

    const badNumber = runCli(['investigate', '--confirm', '0']);
    expectCli(badNumber, 2);
    expect(badNumber.stderr).toContain('--confirm must be an integer ≥ 1');

    const badFlag = runCli(['replay', '--nope']);
    expectCli(badFlag, 2);
    expect(badFlag.stderr).toContain('Unknown option --nope.');

    const badResume = runCli(['investigate', '--resume', 'abc', '--confirm', '2']);
    expectCli(badResume, 2);
    expect(badResume.stderr).toContain('--confirm cannot be used with --resume.');
  });

  it('reports missing investigations as runtime errors', () => {
    const ws = createWorkspace('passing');
    cleanups.push(ws.cleanup);
    const result = runCli(['replay', '--root', ws.root, 'latest']);
    expectCli(result, 1);
    expect(result.stderr).toContain('No investigations yet');

    const missing = runCli(['export', '--root', ws.root, 'no-such-id']);
    expectCli(missing, 1);
    expect(missing.stderr).toContain('Investigation not found: no-such-id');
  });
});
