# polluter

**Find the test that pollutes another.** Polluter turns “this test only fails in
some file orders” into a minimal, verified, replayable reproduction — locally,
without uploading your code or test history anywhere.

It is built for Vitest suites that leak state between test files: globals,
shared module state, `process.env`, files, ports, and so on — especially suites
using `isolate: false`.

```sh
npx polluter investigate --discover
npx polluter replay .polluter/latest
npx polluter verify .polluter/latest
npx polluter export .polluter/latest --sanitize
```

## What it does

Polluter runs each probe in a **fresh Node process** using your project’s own
installed Vitest and config, with a custom sequencer that enforces exactly the
requested file order (one worker, no retries, no bail, no shuffle). It then:

1. Runs the canonical (sorted) file order to record baseline failures.
2. Investigates a failing order: `--seed`, `--order`, or `--discover` (seeded
   orders) — or uses the baseline order when that fails.
3. Picks a failing file as the **victim** and validates that it passes alone
   but fails after its preceding files (`--confirm` repetitions, default 3).
4. Minimises the preceding files with ordered delta debugging, preserving
   their execution order and caching every observation in a journal.
5. Verifies that the minimal sequence reproduces and that removing any listed
   polluter makes the target failure disappear.
6. Writes an append-only capsule and an offline HTML report under
   `.polluter/investigations/<id>/`.

The result is **1-minimal** — no single remaining file can be removed — not a
claim to be the globally smallest sequence. Polluter reports only what it
observed: it does not guess root causes and never edits your project files or
tests. It writes only under `.polluter/`.

## Requirements and supported runners

- Node.js **22.12+** (your installed Vitest version may require a newer Node).
- Vitest **3.2+, 4.x, or 5.x**, installed in the project being investigated.
- File-level ordering only: a “test file” is the smallest unit. Within-file
  order, parallel-worker interactions, Jest, and other runners are out of scope
  for this release.

Vitest restores `vi.spyOn` mocks between test files even with `isolate: false`,
so mock-registry leakage is not something Polluter tests or claims. Shared
module state, globals, environment variables, and filesystem state are.

## Quickstart

Run from the root of a Vitest project (the directory Polluter may write
`.polluter/` into):

```sh
# 1. Search seeded orders (default seeds 1..25) for an order-dependent failure.
npx polluter investigate --discover

# Other ways to choose the failing order:
npx polluter investigate --seed 184302
npx polluter investigate --order ci-order.txt

# Limit the baseline and every seeded order to two directories.
npx polluter investigate --include packages/core --include packages/parser --discover

# Test canonical vs reverse canonical order directly (fast pair-inversion check).
npx polluter investigate --reverse

# Exclude slow or browser-only directories, or emit JSON for automation.
npx polluter investigate --exclude test/e2e --reverse --json

# 2. Re-run the minimal sequence, check the environment and re-verify it,
#    and export a sanitised copy to share.
npx polluter replay .polluter/latest
npx polluter verify .polluter/latest
npx polluter export .polluter/latest --sanitize
```

`ci-order.txt` lists one test file per line in execution order (blank lines and
`#` comments are ignored; paths may be relative to the project root or
absolute). A capsule reference can be `latest` (the default), an investigation
id, a capsule directory, or `.polluter/latest`.

## Commands

| Command | What it does |
| --- | --- |
| `polluter investigate [options]` | Find, minimise, and verify an order-dependent failure. |
| `polluter replay [capsule] [--times n] [--timeout s] [--root dir]` | Re-run the capsule’s minimal sequence in a fresh process and report each verdict. Never mutates the capsule. |
| `polluter verify [capsule] [--confirm n] [--timeout s] [--force] [--root dir]` | Check the checkout fingerprint, then re-check victim-alone, the minimal sequence, and each polluter’s removal. |
| `polluter export [capsule] [--out dir] [--include-errors] [--sanitize] [--root dir]` | Write a sanitised `manifest.json`, `journal.jsonl`, and `report.html`. Exports are always sanitised; `--sanitize` is accepted explicitly. |
| `polluter help [command]`, `polluter --version` | Usage and version. |

### `investigate` options

| Option | Default | Meaning |
| --- | --- | --- |
| `--root <dir>` | current directory | Project root. |
| `--config <file>` | Vitest discovery | Vitest config file. |
| `--project <name>` | all projects | Restrict to a Vitest project; repeatable or comma-separated. |
| `--include <path>` | all files | Select a literal file or directory under the project root. Repeat to combine selections. Each path must match. |
| `--exclude <path>` | none | Exclude a literal file or directory from the selected suite. Repeat to combine exclusions. Each path must match. |
| `--no-isolate` | off | Override Vitest file isolation to `false` (recorded in the capsule and fingerprint). Use only to check shared-worker readiness; findings may not reproduce under the project default config. |
| `--reverse` | off | Investigate the reverse canonical file order (cannot be combined with `--seed`, `--order`, or `--discover`). |
| `--discover` | off | Search seeded orders directly instead of trying baseline failures first. |
| `--seeds <n>` / `--start-seed <n>` | `25` / `1` | Number and first value of unique seeded orders tried by discovery. |
| `--seed <n>` | — | Investigate this exact seeded order (cannot be combined with `--order`, `--reverse`, or `--discover`). |
| `--order <file>` | — | Investigate this exact order file (cannot be combined with `--seed`, `--reverse`, or `--discover`). |
| `--victim <file>` | auto | Only consider this failing test file. |
| `--test <name>` | all failing tests in victim | Narrow the target failure to a test name (exact or a `Suite > test` suffix); repeatable. |
| `--confirm <n>` | `3` | Repetitions for victim validation and final verification. |
| `--probe-runs <n>` | `1` | Repetitions per minimisation probe. |
| `--max-runs <n>` | `300` | Test-run budget for this invocation. |
| `--max-time <seconds>` | none | Wall-time budget for this invocation. |
| `--max-candidates <n>` | `8` | Maximum failing files validated as victim candidates. |
| `--timeout <seconds>` | `60` | Timeout per test run; the child process group is killed. |
| `--json` | off | Write a single JSON summary to stdout and send progress logs to stderr. Also supported by `replay`, `verify`, and `export`. |
| `--resume <capsule>` | — | Continue a `running`, `interrupted`, `budget-exhausted`, or `error` investigation from its journal. May only be combined with `--root`, `--max-runs`, `--max-time`, `--timeout`, and `--json`. |

`investigate` exit codes: `0` when a diagnosis completes (for example
`minimized`, `ordinary-failure`, `no-failure-found`, `unstable`,
`not-reproduced`); `1` when incomplete or failed (`budget-exhausted`,
`interrupted`, `error`, or a replay/verification failure); `2` for invalid
usage.

A scoped investigation can only identify polluters inside the selection. The
capsule records the paths and fingerprints the selected file list for resume,
replay and verification. An explicit order must stay inside the selection.

A timeout, unhandled runner error, or missing, duplicate or out-of-order file
stops the investigation with exit code 1. After resolving the problem, use
`--resume latest` to retry the failed experiment. Earlier completed experiments
stay cached and the journal retains the failed attempt.

When a victim candidate fails consistently alone, Polluter stops with
`ordinary-failure` — it is not order dependent. If repetitions disagree it
stops with `unstable` and reports no polluter. A budget or interrupt keeps all
completed experiments; use `--resume` to continue.

## Capsule and report

```text
.polluter/
  .gitignore                 # ignores everything below
  latest                     # id of the latest investigation
  investigations/<id>/
    manifest.json            # options, suite, outcome, fingerprint, stats, warnings
    journal.jsonl            # append-only experiments (cache + resume evidence)
    logs/<experiment>.log    # raw Vitest output (private: may contain secrets)
    report.html              # self-contained offline report (no JavaScript, strict CSP)
  exports/<id>/              # sanitised exports (manifest, journal, report)
```

The fingerprint records Node, Vitest, OS/arch, timezone, package manager,
config file hash, lockfile hash, git revision and dirty flag, and test-file
list hash. It never records hostname, username, or environment-variable values.

- `replay` prints a warning if the checkout differs from the recorded
  fingerprint, then reports whether every run reproduced the target failure.
- `verify` blocks on **major** fingerprint differences (Node, Vitest, arch,
  timezone, package manager, config/lockfile/test-list hashes, git revision)
  unless `--force` is given. Minor differences (OS, dirty flag, config/lockfile
  filename) are warnings. With `--force`, checks still run and exit 0 if they
  pass, but the output labels them as checks in a changed environment — not a
  promise that the failure reproduces there.
- `verify` expects the victim alone to pass, the minimal sequence to reproduce
  the target failure, and each single-polluter removal to stop reproducing it
  (clean pass or an unrelated failure).

## Sanitised export

Raw manifests, journals, and runner logs are private: they contain absolute
project paths and can contain error text or secrets from your tests. `export`
always produces a sanitised copy:

- every string in the manifest and journal has absolute project-root paths
  replaced with `<root>` and home-directory paths with `~`;
- runner error summaries, journal messages and victim errors are removed unless `--include-errors` is
  given (then they are kept path-redacted);
- raw runner logs are never included, and the exported report has no log links;
- the manifest’s `redactions` list records exactly what was done.

Review an export before sharing it. Test names and file-relative test paths are
kept as evidence.

## Safety

- Polluter executes your project’s tests with your permissions. Review tests
  before running them; use a disposable checkout or container for unknown
  suites.
- Polluter never edits project files and writes only under `.polluter/`.
- No network access, no telemetry, no AI, and no automatic “fixes”.
- Ctrl-C (SIGINT/SIGTERM) kills the active child process group, records
  completed evidence, marks the capsule `interrupted`, and exits non-zero.
  Pressing Ctrl-C again exits immediately; run `investigate --resume <id>` to
  continue.

## Development and launch gates

```sh
npm install
npm run typecheck
npm run build
npm run test:unit            # fake-oracle state machine, ddmin, verdicts, capsule, report
npm run test:integration     # real Vitest fixtures (Vitest 5.x from devDependencies)
npm run test:cross-version   # real fixtures against Vitest 3.2.7, 4.1.12, and 5.1.2
npm test                     # unit + integration
node scripts/smoke.mjs       # npm pack + install tarball into a temp project + README quickstart
```

Verified during this release: 114 unit tests, real-Vitest fixtures for globals,
shared module state, `process.env`, filesystem markers, ordinary failures,
seeded discovery, replay/verify/export/resume and SIGINT interruption
workflows, cross-version checks on Vitest 3.2.7, 4.1.12, and 5.1.2, and an
end-to-end package smoke test. The dogfood fixture `vitest-mockbug` reduces to
`src/file1.test.ts → src/file2.test.ts` with a verified minimal sequence.

## Limits

Stage 1 is deliberately small and honest:

- file-level ordering, one worker, supported Vitest versions as listed above;
- no shared-state tracing, no within-file ordering, no parallel-worker
  reproduction;
- no CI/PR integration, hosted service, or telemetry;
- 1-minimal reproductions, not proofs of a unique cause.

See [docs/spec.md](docs/spec.md) for the full Stage 1 contract and out-of-scope
items.

Issues and source: <https://github.com/CVamsi27/polluter>.

## License

MIT — see [LICENSE](LICENSE).
