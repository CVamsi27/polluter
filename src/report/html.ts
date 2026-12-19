import path from 'node:path';
import type { ExperimentRecord, Manifest } from '../capsule/capsule.js';

/** Escape for HTML text and double-quoted attribute contexts. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STATUS_COLOR: Record<string, string> = {
  minimized: '#1a7f37',
  'budget-exhausted': '#9a6700',
  interrupted: '#9a6700',
  running: '#0969da',
};

function badge(status: string): string {
  const color = STATUS_COLOR[status] ?? '#cf222e';
  return `<span class="badge" style="background:${color}">${escapeHtml(status)}</span>`;
}

function verdictCell(v: string | undefined): string {
  const cls = v === 'expected-failure' ? 'fail' : v === 'pass' ? 'pass' : 'warn';
  return `<span class="v ${cls}">${escapeHtml(v ?? '—')}</span>`;
}

function fileList(files: readonly string[], victim?: string): string {
  return `<ol class="seq">${files
    .map((f) => `<li${f === victim ? ' class="victim"' : ''}><code>${escapeHtml(f)}</code>${f === victim ? ' <em>victim</em>' : ''}</li>`)
    .join('')}</ol>`;
}

export interface ReportOptions {
  /** Directory the report is written to; log links are made relative to it. */
  reportDir?: string;
  includeLogs: boolean;
}

export function renderReport(manifest: Manifest, journal: readonly ExperimentRecord[], options: ReportOptions): string {
  const r = manifest.result;
  const victim = r?.victim;
  const sections: string[] = [];

  sections.push(`<header>
<h1>polluter ${badge(manifest.status)}</h1>
<p class="msg">${escapeHtml(manifest.message)}</p>
<p class="meta">Investigation <code>${escapeHtml(manifest.id)}</code> · ${escapeHtml(manifest.createdAt)} · ${manifest.stats.runs} test runs in ${manifest.stats.experiments} experiments · ${(manifest.stats.durationMs / 1000).toFixed(1)}s</p>
</header>`);

  if (manifest.sequence && manifest.sequence.length > 0) {
    const isolationNote =
      manifest.options.isolate === false
        ? 'with file isolation disabled via --no-isolate'
        : "with the project's own configuration";
    sections.push(`<section><h2>Minimal reproduction</h2>
${fileList(manifest.sequence, victim)}
${manifest.replay ? `<p>Replay:</p><pre>${escapeHtml(manifest.replay)}</pre>` : ''}
<p class="note">1-minimal: removing any single polluter makes the target failure disappear. Files run serially in one worker, in this order, ${isolationNote}.</p>
</section>`);
  } else if (r?.partial && r.partial.length > 0 && victim) {
    sections.push(`<section><h2>Partial result (incomplete)</h2>
<p>The smallest sequence known to reproduce when the investigation stopped. It is <strong>not</strong> verified as minimal.</p>
${fileList([...r.partial, victim], victim)}</section>`);
  }

  if (victim) {
    const errors = journal.flatMap((e) => (e.victim === victim ? e.runs.flatMap((run) => (run.verdict === 'expected-failure' ? run.victimErrors ?? [] : [])) : []));
    const firstByTest = new Map<string, string>();
    for (const e of errors) if (!firstByTest.has(e.test)) firstByTest.set(e.test, e.message);
    sections.push(`<section><h2>Victim failure</h2>
<p><code>${escapeHtml(victim)}</code> — target test(s):</p>
<ul>${(r?.target ?? []).map((t) => `<li><code>${escapeHtml(t)}</code>${firstByTest.has(t) ? `<pre>${escapeHtml(firstByTest.get(t))}</pre>` : ''}</li>`).join('')}</ul>
</section>`);
  }

  if (r?.verification) {
    const v = r.verification;
    sections.push(`<section><h2>Verification</h2><table>
<tr><th>Check</th><th>Verdict</th></tr>
<tr><td>Victim alone</td><td>${verdictCell(v.victimAlone)}</td></tr>
<tr><td>Polluters + victim</td><td>${verdictCell(v.minimal)}</td></tr>
${v.removals.map((x) => `<tr><td>Without <code>${escapeHtml(x.file)}</code></td><td>${verdictCell(x.verdict)}</td></tr>`).join('')}
</table></section>`);
  }

  if (r?.candidates && r.candidates.length > 0) {
    sections.push(`<section><h2>Victim candidates</h2><table><tr><th>File</th><th>Result</th><th>Detail</th></tr>
${r.candidates.map((c) => `<tr><td><code>${escapeHtml(c.file)}</code></td><td>${escapeHtml(c.result)}</td><td>${escapeHtml(c.detail ?? '')}</td></tr>`).join('')}
</table></section>`);
  }

  if (manifest.warnings.length > 0) {
    sections.push(`<section><h2>Warnings</h2><ul>${manifest.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></section>`);
  }

  sections.push(`<section><h2>Experiments</h2><table>
<tr><th>ID</th><th>Kind</th><th>Sequence</th><th>Runs</th><th>Verdict</th><th>Time</th></tr>
${journal
  .map((e) => {
    const runs = e.runs
      .map((run) => {
        const label = run.verdict ?? (run.kind === 'completed' ? `${Object.keys(run.failures ?? {}).length} failing` : run.kind);
        const link =
          options.includeLogs && run.logFile && options.reportDir
            ? ` <a href="${escapeHtml(path.relative(options.reportDir, run.logFile).split(path.sep).join('/'))}">log</a>`
            : '';
        return `${escapeHtml(label)}${link}`;
      })
      .join('<br>');
    const seq = e.victim ? `${e.sequence.length - 1} + victim` : `${e.sequence.length} files${e.seed !== undefined ? ` (seed ${e.seed})` : ''}`;
    const ms = e.runs.reduce((s, x) => s + x.durationMs, 0);
    return `<tr><td>${escapeHtml(e.id)}</td><td>${escapeHtml(e.kind)}</td><td><details><summary>${escapeHtml(seq)}</summary>${fileList(e.sequence, e.victim)}</details></td><td>${runs}</td><td>${e.verdict ? verdictCell(e.verdict) : ''}</td><td>${(ms / 1000).toFixed(1)}s</td></tr>`;
  })
  .join('\n')}
</table></section>`);

  const fp = manifest.fingerprint;
  sections.push(`<section><h2>Environment</h2><table>
${Object.entries(fp)
  .map(([k, val]) => `<tr><th>${escapeHtml(k)}</th><td><code>${escapeHtml(val)}</code></td></tr>`)
  .join('')}
<tr><th>projects</th><td>${manifest.suite.projects.map((p) => `<code>${escapeHtml(p.name || '(root)')}</code> isolate=${escapeHtml(p.isolate)} pool=${escapeHtml(p.pool)}`).join('<br>')}</td></tr>
</table></section>`);

  if (manifest.redactions) {
    sections.push(`<section><h2>Redactions</h2><ul>${manifest.redactions.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></section>`);
  }

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>polluter · ${escapeHtml(manifest.status)} · ${escapeHtml(victim ?? manifest.id)}</title>
<style>
body{font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem;color:#1f2328}
h1{font-size:1.6rem;margin:0}h2{font-size:1.15rem;border-bottom:1px solid #d0d7de;padding-bottom:.3rem;margin-top:2rem}
.badge{color:#fff;border-radius:2em;padding:.15em .7em;font-size:.8rem;vertical-align:middle}
.msg{font-size:1.05rem}.meta,.note{color:#59636e}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #d0d7de;padding:.35rem .5rem;text-align:left;vertical-align:top}
th{background:#f6f8fa}pre{background:#f6f8fa;padding:.6rem;overflow:auto;white-space:pre-wrap}
code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}
.seq li.victim{font-weight:600}.v{font-weight:600}.v.fail{color:#cf222e}.v.pass{color:#1a7f37}.v.warn{color:#9a6700}
details summary{cursor:pointer}
</style></head><body>
${sections.join('\n')}
<footer class="meta"><p>Generated offline by polluter ${escapeHtml(manifest.tool.version)}. This page makes no network requests.</p></footer>
</body></html>
`;
}
