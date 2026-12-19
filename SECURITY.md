# Security Policy

## Supported versions

Polluter is pre-1.0. Security fixes land on the latest published `0.x` release.

| Version | Supported |
| ------- | --------- |
| 0.1.x   | Yes       |
| < 0.1   | No        |

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Report privately through GitHub's
[private vulnerability reporting](https://github.com/CVamsi27/polluter/security/advisories/new).
If that is unavailable, email the maintainer at the address in the repository's
commit metadata.

Include what you can:

- Affected version (`polluter --version`) and Node.js version.
- The command you ran and the relevant part of `.polluter/` (sanitised with
  `polluter export --sanitize` where possible).
- What you expected versus what happened, and why it is a security issue.

You will get an acknowledgement, an assessment, and a fix or mitigation plan.
Please give a reasonable window to ship a fix before public disclosure; credit
is offered in the advisory unless you prefer to stay anonymous.

## Scope

Polluter is a local-first CLI. It runs the target project's own Vitest
installation, test files, and config, so **it executes code from the repository
you point it at** — that is expected behaviour, not a vulnerability. Treat
untrusted repositories the way you would treat running their test suite.

In scope:

- Writing outside the project root or outside `.polluter/`.
- Reading or exfiltrating files it should not, including leaking secrets into
  capsules, reports, logs, or sanitised exports.
- Command or argument injection through file names, config values, order files,
  or capsule contents.
- Path traversal in `--root`, `--order`, `replay`, `verify`, `export`, or
  `--resume`.
- Report output that executes script (the HTML report is offline and
  JavaScript-free; escaping or CSP bypasses are in scope).
- Supply-chain issues in the published package or its GitHub Actions.

Out of scope:

- A test in the target project doing something malicious. That is the project's
  code running, and Polluter reports it rather than sandboxes it.
- Denial of service from intentionally huge or pathological test suites.
- Findings that require an already-compromised machine or account.

## Hardening already in place

- Branch protection on `main`: pull requests, conversation resolution, linear
  history, no force pushes, no deletions.
- Secret scanning with push protection, Dependabot alerts and security updates,
  CodeQL analysis, and private vulnerability reporting.
- GitHub Actions run with read-only default permissions and pinned action
  commits.
- Capsules stay under `.polluter/`, and `export` redacts absolute paths by
  default.
