# polluter — Stage 1 specification

> Working name was **FlakeLab**; `flakelab` is already taken on npm by an unrelated
> Playwright tool, so the project ships as **`polluter`**: it finds the test that
> pollutes another.

## Problem

A Vitest suite passes in one file order and fails in another (typically with
`isolate: false`, or with shared external state such as files, env, ports or
databases). Developers know *which* test failed but not *which earlier test file
caused it*. Re-running "until it fails" and bisecting by hand takes hours.

## Promise

Turn "this test fails only in some orders" into a **minimal, verified,
replayable reproduction** — locally, without uploading code or history anywhere.

```sh
npx polluter investigate --discover          # search seeded orders for a failure
npx polluter investigate --seed 184302       # use a known failing polluter seed
npx polluter investigate --order ci-order.txt # use an exact order (e.g. from CI)
npx polluter replay .polluter/latest
npx polluter verify .polluter/latest
npx polluter export .polluter/latest --sanitize
```

## Architecture (one package, enforced module boundaries)

| Module | Responsibility | May import |
| --- | --- | --- |
| `core` | ddmin, verdicts, investigation state machine, budgets, seeded orders | nothing project-specific |
| `runner-vitest` | list files, run an exact file sequence in a fresh child process, normalise results | `core` types |
| `capsule` | manifest, append-only journal, fingerprints, sanitisation | `core` types |
| `report` | offline static HTML (no JS, strict CSP) | `capsule` types |
| `cli` | `investigate`, `replay`, `verify`, `export` | everything |

The approved design listed these as separate packages. Stage 1 ships them as one
npm package (`polluter`) so `npx polluter` just works; the module boundaries are
kept so they can be split when a second runner adapter exists.

## Execution model

* Each probe runs in a **fresh Node child process** that loads the project's own
  Vitest (`vitest/node`) and config, then runs exactly the requested files.
* Overrides applied to every probe: custom sequencer (exact order),
  `fileParallelism: false`, `maxWorkers: 1` (one worker, serial), `retry: 0`,
  `bail: 0`, `watch: false`, coverage off, `sequence.shuffle: false`. The
  project's `isolate`, pool, environment, setup files and mocks config are
  preserved unless the user explicitly passes `--no-isolate` (which sets
  `isolate: false`, records a warning, and adds `isolateOverride: false` to the
  capsule fingerprint).
* Multi-project suites whose active files span incompatible isolation modes or
  `sequence.groupOrder` values fail fast with `--project` guidance rather than
  producing misleading interleaving errors.
* The actual execution order is recorded from reporter events
  (`onTestModuleStart` and `onTestModuleEnd` deduplicated per module for
  Vitest 3.2 early import failures) and compared with the requested order.
  Startup/globalSetup failures with zero scheduled files report the underlying
  unhandled error instead of an order mismatch. Missing, repeated or reordered
  starts, unhandled errors and timeouts stop the investigation with `error`.
  Resume retries those experiments while retaining their journal entries.
* Repeatable `--include` and `--exclude` select or remove literal files and
  directory subtrees from Vitest discovery before the baseline, ordering and
  fingerprinting. Resume, replay and verification reuse the recorded selectors.
* `--json` emits a single JSON document on stdout for `investigate`, `replay`,
  `verify`, and `export`, routing progress logs and warnings to stderr.
* Probes have a timeout; the whole process group is killed on timeout/cancel.
* Supported: Vitest **3.2+, 4.x, 5.x**; file-level ordering only.

## Investigation flow

1. **Preflight** — resolve project Vitest, list test files (respecting the config).
2. **Baseline** — run the canonical order (sorted paths) once; record existing failures.
3. **Order** — use `--order`, `--seed`, `--reverse` (reverse canonical order),
   or `--discover` (unique seeded orders, deduplicated against canonical and
   earlier seeds, continuing past candidates already proven ordinary or unstable).
4. **Victim** — choose the failing file (`--victim` overrides; new failures first).
   The *target failure* is the set of failing tests in the victim (`--test` narrows it).
5. **Validate** — victim alone passes ×`confirm`; prefix+victim reproduces ×`confirm`.
   Alone fails consistently → *ordinary failure* (not order dependent).
   Mixed results → *unstable* (intrinsically flaky). Both stop the investigation.
6. **Minimise** — ddmin over the prefix, relative order preserved, every
   observation cached in the journal.
7. **Verify** — minimal sequence reproduces ×`confirm`; each single-file removal
   does not reproduce ×`confirm`; victim alone passes ×`confirm`.
8. **Report** — capsule + offline HTML + exact replay command.

### Verdicts (per experiment)

`pass` · `expected-failure` (target reproduced) · `unexpected-failure` (victim
failed differently) · `unstable` (repeats disagree) · `runner-error` · `timeout`.
Only `expected-failure` counts as a reproduction during minimisation.

### Outcomes (per investigation)

`minimized` · `not-reproduced` · `ordinary-failure` · `unstable` ·
`budget-exhausted` (partial result, explicitly incomplete) · `no-failure-found` ·
`interrupted` · `error`.

Stage 1 claims only what it observed: required files and outcomes. It does not
guess root causes. The result is **1-minimal**, not globally smallest.

## Capsule

`.polluter/investigations/<id>/`

* `manifest.json` — versioned (`schemaVersion: 1`): inputs, options, outcome,
  file list hash, victim, target tests, minimal sequence, verification, warnings,
  fingerprint.
* `journal.jsonl` — append-only experiments (sequence, verdict, failing tests,
  duration, actual order). Used to resume and cache.
* `logs/<experiment>.log` — raw runner output. **Private** (may contain secrets).
* `report.html` — offline evidence report.
* `.polluter/latest` — text file containing the latest investigation id.

Fingerprint: Node, Vitest, OS/arch, timezone, package manager, config file hash,
lockfile hash, git revision + dirty flag, test file list hash. No hostname,
username, or environment-variable values.

Replay requires a compatible checkout; `verify` reports mismatches instead of
promising reproduction.

## Sanitised export

`export --sanitize` writes `.polluter/exports/<id>/` with manifest, journal and
report where absolute paths become project-relative (`<root>`, `~`), error
messages are dropped unless `--include-errors` (then path-redacted), raw logs are
never included, and every redaction is listed in the manifest.

## Safety

* polluter never edits project files; it writes only under `.polluter/`.
* It executes the project's tests with the user's permissions; run unknown
  suites in a disposable checkout or container.
* No network access, no telemetry, no AI.
* Ctrl-C kills the child process group, marks the capsule `interrupted`, and keeps
  all completed evidence; `investigate --resume <id>` continues from the journal.

## Testing and launch gate (design part 3)

1. **Unit (fake oracle):** single polluter, two interacting polluters, unrelated
   files, unresolved/unexpected outcomes, unstable oracle, budget exhaustion,
   cache/resume, seeded shuffle determinism, verdict classification,
   sanitisation and HTML escaping.
2. **Fixture integration (real Vitest):** `isolate: false` suites polluting via
   globals, shared module state, `process.env`, and the filesystem, plus noise
   files and an ordinary failure; assert the exact minimal sequence. (Vitest
   restores `vi.spyOn` mocks after every file even with `isolate: false`, so
   module-mock leakage is not a real pollution vector and is not claimed.)
3. **Cross-version:** the fixture suite runs against Vitest 3.2, 4.x and 5.x.
4. **Dogfood:** `barbeque-squared/vitest-mockbug` must reduce to
   `file1.test.ts → file2.test.ts`, verified.
5. **Package smoke:** `npm pack`, install the tarball into a temp project,
   run `npx polluter investigate` end to end.
6. **Launch:** README quickstart verified verbatim; publish only after 1–5 pass.

## Out of scope for Stage 1

Jest/Playwright adapters, within-file test ordering, parallel-worker
reproduction, shared-state tracing (Stage 2), CI/PR integration (Stage 3),
hosted anything, automatic fixes.
