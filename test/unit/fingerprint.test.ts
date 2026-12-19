import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compareFingerprints, computeFingerprint, hashFileList, sha256, type Fingerprint } from '../../src/capsule/fingerprint.js';
import { tempDir } from './helpers.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function workspace(): string {
  const t = tempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

describe('hashing helpers', () => {
  it('computes sha256 hex', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256(Buffer.from('abc'))).toBe(sha256('abc'));
  });

  it('hashes the file list deterministically regardless of order', () => {
    const a = hashFileList(['src/b.test.ts', 'src/a.test.ts']);
    const b = hashFileList(['src/a.test.ts', 'src/b.test.ts']);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(hashFileList(['src/a.test.ts'])).not.toBe(a);
    expect(hashFileList([])).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('computeFingerprint', () => {
  it('records toolchain, config, lockfile, git and test list metadata', () => {
    const root = workspace();
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ packageManager: 'pnpm@9.12.0' }));
    writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}');
    writeFileSync(path.join(root, 'vitest.config.ts'), 'export default {}\n');
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'src/a.test.ts'), '');
    writeFileSync(path.join(root, 'src/b.test.ts'), '');

    const fp = computeFingerprint({
      root,
      vitestVersion: '5.1.2',
      configFile: path.join(root, 'vitest.config.ts'),
      files: ['src/b.test.ts', 'src/a.test.ts'],
    });

    expect(fp.node).toBe(process.version);
    expect(fp.vitest).toBe('5.1.2');
    expect(fp.os).toContain(' ');
    expect(fp.arch.length).toBeGreaterThan(0);
    expect(fp.timezone.length).toBeGreaterThan(0);
    expect(fp.configFile).toBe('vitest.config.ts');
    expect(fp.configHash).toBe(sha256('export default {}\n').slice(0, 16));
    expect(fp.lockfile).toBe('package-lock.json');
    expect(fp.lockfileHash).toMatch(/^[0-9a-f]{16}$/);
    // package.json packageManager wins over lockfile detection.
    expect(fp.packageManager).toBe('pnpm@9.12.0');
    expect(fp.testFilesHash).toBe(hashFileList(['src/a.test.ts', 'src/b.test.ts']));
    expect(fp.testFileCount).toBe(2);
    // Must never include hostname, username, or env values.
    expect(JSON.stringify(fp)).not.toContain(root);
  });

  it('omits optional fields that do not exist', () => {
    const root = path.join(workspace(), 'nested', 'empty');
    mkdirSync(root, { recursive: true });
    const fp = computeFingerprint({
      root,
      vitestVersion: '4.0.0',
      configFile: path.join(root, 'missing.config.ts'),
      files: ['only.test.ts'],
    });
    expect(fp.configFile).toBeUndefined();
    expect(fp.configHash).toBeUndefined();
    expect(fp.lockfile).toBeUndefined();
    expect(fp.packageManager).toBeUndefined();
  });
});

describe('compareFingerprints', () => {
  const base: Fingerprint = {
    node: 'v22.0.0',
    vitest: '5.1.2',
    os: 'darwin 25.0.0',
    arch: 'arm64',
    timezone: 'UTC',
    packageManager: 'npm',
    configFile: 'vitest.config.ts',
    configHash: 'aaaa',
    lockfile: 'package-lock.json',
    lockfileHash: 'bbbb',
    gitRevision: 'abc123',
    gitDirty: false,
    testFilesHash: 'cccc',
    testFileCount: 3,
  };

  it('reports no differences for identical fingerprints', () => {
    expect(compareFingerprints(base, { ...base })).toEqual([]);
  });

  it('ignores testFileCount because testFilesHash covers it', () => {
    expect(compareFingerprints(base, { ...base, testFileCount: 99 })).toEqual([]);
  });

  it('classifies environment-critical changes as major', () => {
    const changed = compareFingerprints(base, {
      ...base,
      node: 'v24.0.0',
      vitest: '4.0.0',
      arch: 'x64',
      timezone: 'Europe/London',
      packageManager: 'pnpm',
      configHash: 'changed',
      lockfileHash: 'changed',
      gitRevision: 'def456',
      testFilesHash: 'changed',
    });
    expect(changed.map((d) => d.field).sort()).toEqual(
      ['arch', 'configHash', 'gitRevision', 'lockfileHash', 'node', 'packageManager', 'testFilesHash', 'timezone', 'vitest'].sort(),
    );
    expect(changed.every((d) => d.severity === 'major')).toBe(true);
    const nodeDiff = changed.find((d) => d.field === 'node');
    expect(nodeDiff).toMatchObject({ recorded: 'v22.0.0', current: 'v24.0.0' });
  });

  it('classifies incidental differences as minor', () => {
    const changed = compareFingerprints(base, {
      ...base,
      os: 'linux 6.0.0',
      gitDirty: true,
      configFile: 'other.config.ts',
      lockfile: 'yarn.lock',
    });
    expect(changed.map((d) => d.field).sort()).toEqual(['configFile', 'gitDirty', 'lockfile', 'os']);
    expect(changed.every((d) => d.severity === 'minor')).toBe(true);
  });

  it('classifies isolateOverride differences as major', () => {
    const root = workspace();
    const withOverride = computeFingerprint({
      root,
      vitestVersion: '5.1.2',
      files: ['a.test.ts'],
      isolateOverride: false,
    });
    const withoutOverride = computeFingerprint({
      root,
      vitestVersion: '5.1.2',
      files: ['a.test.ts'],
    });
    expect(withOverride.isolateOverride).toBe(false);
    expect(withoutOverride.isolateOverride).toBeUndefined();
    const diffs = compareFingerprints(withOverride, withoutOverride);
    expect(diffs).toEqual([
      { field: 'isolateOverride', recorded: false, current: undefined, severity: 'major' },
    ]);
  });
});
