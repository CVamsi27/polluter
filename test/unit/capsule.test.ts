import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  Capsule,
  readJournal,
  resolveCapsuleDir,
  setLatest,
  stateDir,
  writeJsonAtomic,
  newInvestigationId,
  SCHEMA_VERSION,
} from '../../src/capsule/capsule.js';
import { makeJournal, makeManifest, tempDir } from './helpers.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function workspace(): string {
  const t = tempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

describe('newInvestigationId', () => {
  it('formats a UTC timestamp plus a short random suffix', () => {
    const id = newInvestigationId(new Date('2026-12-19T09:20:30.123Z'));
    expect(id).toMatch(/^20261219-092030-[a-z0-9]{4}$/);
    const ids = new Set(Array.from({ length: 20 }, () => newInvestigationId()));
    expect(ids.size).toBeGreaterThan(15);
  });
});

describe('Capsule', () => {
  it('creates the capsule directory and a private .gitignore', () => {
    const root = workspace();
    const capsule = Capsule.create(root, 'inv-1');
    expect(capsule.dir).toBe(path.join(root, '.polluter', 'investigations', 'inv-1'));
    expect(existsSync(capsule.dir)).toBe(true);
    expect(existsSync(capsule.logDir)).toBe(true);
    expect(readFileSync(path.join(root, '.polluter', '.gitignore'), 'utf8')).toBe('*\n');
    expect(SCHEMA_VERSION).toBe(1);
  });

  it('appends to the journal and reloads records, keys, and the id counter', () => {
    const root = workspace();
    const capsule = Capsule.create(root, 'inv-1');
    const journal = makeJournal();
    for (const record of journal) capsule.append(record);
    expect(capsule.nextId()).toBe('e0003');

    const lines = readFileSync(capsule.journalPath, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);

    const reloaded = new Capsule(capsule.dir);
    expect(reloaded.experiments).toEqual(journal);
    expect(reloaded.find(journal[0]!.key)).toEqual(journal[0]);
    expect(reloaded.nextId()).toBe('e0003');
  });

  it('keeps the first record for a key while retaining later replays in the journal', () => {
    const root = workspace();
    const capsule = Capsule.create(root, 'inv-1');
    const first = makeJournal()[1]!;
    const second = makeJournal()[0]!;
    capsule.append(first);
    capsule.append({ ...second, key: first.key, verdict: 'pass', id: capsule.nextId() });
    expect(capsule.find(first.key)?.id).toBe(first.id);
    expect(capsule.find(first.key)?.verdict).toBe('expected-failure');
    expect(capsule.experiments).toHaveLength(2);

    const reloaded = new Capsule(capsule.dir);
    expect(reloaded.find(first.key)?.id).toBe(first.id);
    expect(reloaded.experiments).toHaveLength(2);
  });

  it('handles missing, malformed, and torn journal lines', () => {
    const root = workspace();
    const capsule = Capsule.create(root, 'inv-1');
    expect(readJournal(capsule.journalPath)).toEqual([]);
    expect(readJournal(path.join(root, 'does-not-exist.jsonl'))).toEqual([]);

    const journal = makeJournal();
    writeFileSync(capsule.journalPath, `${JSON.stringify(journal[0])}\nnot json at all\n${JSON.stringify(journal[1])}\n{"torn":`);
    expect(readJournal(capsule.journalPath)).toEqual(journal);
    expect(new Capsule(capsule.dir).nextId()).toBe('e0003');
  });

  it('writes manifests atomically and reads them back', () => {
    const root = workspace();
    const capsule = Capsule.create(root, 'inv-1');
    expect(capsule.hasManifest()).toBe(false);
    const manifest = makeManifest({ root });
    writeJsonAtomic(capsule.manifestPath, manifest);
    expect(capsule.hasManifest()).toBe(true);
    expect(capsule.readManifest()).toEqual(manifest);
    const files = readFileSync(capsule.manifestPath, 'utf8');
    expect(files.endsWith('\n')).toBe(true);
  });

  it('tolerates a crash-damaged journal line when constructing', () => {
    const root = workspace();
    const capsule = Capsule.create(root, 'inv-1');
    const journal = makeJournal();
    writeFileSync(capsule.journalPath, `${JSON.stringify(journal[0])}\n{"broken":\n${JSON.stringify(journal[1])}\n`);
    const reloaded = new Capsule(capsule.dir);
    expect(reloaded.experiments).toEqual(journal);
  });
});

describe('resolveCapsuleDir', () => {
  function setup(): { root: string; capsuleDir: string; id: string } {
    const root = workspace();
    const capsule = Capsule.create(root, '20261219-000000-abcd');
    const id = '20261219-000000-abcd';
    writeJsonAtomic(capsule.manifestPath, makeManifest({ id, root }));
    setLatest(root, id);
    return { root, capsuleDir: capsule.dir, id };
  }

  it('resolves latest, the latest file path, a bare id, and a direct directory', () => {
    const { root, capsuleDir, id } = setup();
    expect(readFileSync(path.join(stateDir(root), 'latest'), 'utf8')).toBe(`${id}\n`);
    expect(resolveCapsuleDir(root, undefined)).toBe(capsuleDir);
    expect(resolveCapsuleDir(root, 'latest')).toBe(capsuleDir);
    expect(resolveCapsuleDir(root, '.polluter/latest')).toBe(capsuleDir);
    expect(resolveCapsuleDir(root, path.join(root, '.polluter', 'latest'))).toBe(capsuleDir);
    expect(resolveCapsuleDir(root, id)).toBe(capsuleDir);
    expect(resolveCapsuleDir(root, capsuleDir)).toBe(capsuleDir);
    expect(resolveCapsuleDir(root, path.relative(root, capsuleDir))).toBe(capsuleDir);
  });

  it('reports missing investigations clearly', () => {
    const root = workspace();
    expect(() => resolveCapsuleDir(root, undefined)).toThrow(/No investigations yet/);
    expect(() => resolveCapsuleDir(root, 'missing-id')).toThrow(/Investigation not found/);

    setLatest(root, 'ghost');
    expect(() => resolveCapsuleDir(root, 'latest')).toThrow(/Investigation not found/);
  });
});

it('keeps failed attempts in the journal but reuses the first completed retry on resume', () => {
  const capsule = Capsule.create(workspace(), 'retry');
  const baseline = makeJournal()[0]!;
  capsule.append({ ...baseline, runs: [{ kind: 'timeout', durationMs: 5 }] });
  expect(capsule.find(baseline.key)).toBeUndefined();
  capsule.append({ ...baseline, id: 'e0002' });
  const resumed = new Capsule(capsule.dir);
  expect(resumed.experiments).toHaveLength(2);
  expect(resumed.find(baseline.key)?.id).toBe('e0002');
  expect(resumed.nextId()).toBe('e0003');
});
