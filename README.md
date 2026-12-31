# polluter

> **Maintenance notice.** The npm release is being retired. Existing pinned installs and previously saved reproductions can still be used. Keep the original Vitest version, config and lockfile when replaying an investigation.

## Reproduce file-order problems with Vitest

If Vitest is already installed in your project, try a [fixed file shuffle and seed](https://vitest.dev/guide/cli#sequence-shuffle-files). Start with the isolation setting used by your failing suite.

```sh
npx vitest run --sequence.shuffle.files --sequence.seed=42 --no-file-parallelism --no-cache
npx vitest run --sequence.shuffle.files --sequence.seed=42 --no-file-parallelism --no-cache --isolate
```

Keep the file list, seed and runtime fixed between runs. The included `test/fixtures/globals` example on Vitest 5.1.2 failed one of four tests with shared state and passed all four with isolation. A shared filesystem or database can still leak state across isolated files. Fix the cleanup and rerun the original command.

These controls help diagnose shared state. Vitest does not minimize file sequences or read Polluter capsules. For those workflows, retain your existing pinned environment and verify the saved case before removing Polluter. The commands below document the original tool.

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

# 2. Re-run the minimal sequence, check the environment and re-verify it,
#    and export a sanitised copy to share.
npx polluter replay .polluter/latest
npx polluter verify .polluter/latest
npx polluter export .polluter/latest --sanitize
```

Use each test path only once. If two lines point to the same file, the CLI reports both line numbers before running tests.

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
| `--discover` | off | Search seeded orders directly instead of trying baseline failures first. |
| `--seeds <n>` / `--start-seed <n>` | `25` / `1` | Number and first value of seeds tried by discovery. |
| `--seed <n>` | — | Investigate this exact seeded order (cannot be combined with `--order` or `--discover`). |
| `--order <file>` | — | Investigate this exact order file (cannot be combined with `--seed` or `--discover`). |
| `--victim <file>` | auto | Only consider this failing test file. |
| `--test <name>` | all failing tests in victim | Narrow the target failure to a test name (exact or a `Suite > test` suffix); repeatable. |
| `--confirm <n>` | `3` | Repetitions for victim validation and final verification. |
| `--probe-runs <n>` | `1` | Repetitions per minimisation probe. |
| `--max-runs <n>` | `300` | Test-run budget for this invocation. |
| `--max-time <seconds>` | none | Wall-time budget for this invocation. |
| `--max-candidates <n>` | `8` | Maximum failing files validated as victim candidates. |
| `--timeout <seconds>` | `60` | Timeout per test run; the child process group is killed. |
| `--resume <capsule>` | — | Continue a `running`, `interrupted`, `budget-exhausted`, or `error` investigation from its journal. May only be combined with `--root`, `--max-runs`, `--max-time`, and `--timeout`. |

`investigate` exit codes: `0` when a diagnosis completes (for example
`minimized`, `ordinary-failure`, `no-failure-found`, `unstable`,
`not-reproduced`); `1` when incomplete or failed (`budget-exhausted`,
`interrupted`, `error`, or a replay/verification failure); `2` for invalid
usage.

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
- error messages and victim errors are removed unless `--include-errors` is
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

To inventory this checkout with Vitest 5.1.2, run
`npx vitest list --no-static-parse --json` from a trusted checkout. This loads
the test modules so the four cases generated by the fixture loop are listed
separately. Static listing can also mistake [helpers whose names start with
`test`](https://github.com/vitest-dev/vitest/issues/12122) for test cases.
Use the same filters for discovery and execution.

This branch has 115 unit tests, real-Vitest fixtures for globals,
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
