import { describe, expect, it } from 'vitest';
import { escapeHtml, renderReport } from '../../src/report/html.js';
import { makeJournal, makeManifest } from './helpers.js';

describe('escapeHtml', () => {
  it('escapes all five significant characters', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    );
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(42)).toBe('42');
  });
});

describe('renderReport', () => {
  it('renders a self-contained offline minimized report', () => {
    const manifest = makeManifest();
    const journal = makeJournal();
    const html = renderReport(manifest, journal, {
      reportDir: '/tmp/private-project/.polluter/investigations/x',
      includeLogs: true,
    });

    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain('<script');
    expect(html).not.toContain('http://');
    expect(html).not.toContain('https://');
    expect(html).toContain('Minimal reproduction');
    expect(html).toContain('<code>src/a.test.ts</code>');
    expect(html).toContain('<li class="victim"><code>src/z.test.ts</code> <em>victim</em></li>');
    expect(html).toContain('npx polluter replay .polluter/investigations/20261219-000000-abcd');
    expect(html).toContain('Verification');
    expect(html).toContain('Victim failure');
    expect(html).toContain('Victim candidates');
    expect(html).toContain('Experiments');
    expect(html).toContain('Environment');
    expect(html).toContain('e0001');
    expect(html).toContain('e0002');
    // Relative log links are generated only when logs are included.
    expect(html).toContain('href="logs/e0001.log"');
  });

  it('omits log links and redactions when not present', () => {
    const html = renderReport(makeManifest(), makeJournal(), { reportDir: '/proj', includeLogs: false });
    expect(html).not.toContain('href="logs/');
    expect(html).not.toContain('<h2>Redactions</h2>');
    const relative = renderReport(makeManifest(), makeJournal(), { includeLogs: true });
    expect(relative).not.toContain('href="');
  });

  it('escapes hostile strings from the manifest, journal, and fingerprints', () => {
    const manifest = makeManifest({
      message: '<script>alert("message")</script>',
      warnings: ['<img src=x onerror=alert(1)>'],
      redactions: ['<b>redacted</b>'],
    });
    manifest.suite.projects = [{ name: '<iframe src=//evil>', isolate: false, pool: '"><svg>' }];
    manifest.fingerprint.os = '<script>os</script>';
    manifest.result!.candidates = [
      { file: 'src/<x>.test.ts', result: 'unstable', detail: '<img src=x onerror=alert(2)>' },
    ];
    const journal = makeJournal();
    journal[1]!.runs[0]!.victimErrors = [{ test: '<test>', message: '<script>err</script>' }];
    manifest.result!.target = ['<test>'];
    journal[1]!.victim = 'src/<z>.test.ts';
    journal[1]!.sequence = ['src/<a>.test.ts', 'src/<z>.test.ts'];
    manifest.result!.victim = 'src/<z>.test.ts';
    manifest.sequence = ['src/<a>.test.ts', 'src/<z>.test.ts'];

    const html = renderReport(manifest, journal, { reportDir: '/proj', includeLogs: false });
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<script>os');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<b>redacted</b>');
    expect(html).not.toContain('<iframe');
    expect(html).toContain('&lt;script&gt;alert(&quot;message&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;');
    expect(html).toContain('&lt;script&gt;os&lt;/script&gt;');
    expect(html).toContain('&lt;iframe src=//evil&gt;');
    expect(html).toContain('&lt;script&gt;err&lt;/script&gt;');
    expect(html).not.toContain('href="');
  });

  it('shows a partial, explicitly incomplete result for budget-exhausted capsules', () => {
    const manifest = makeManifest({
      status: 'budget-exhausted',
      message: 'Run budget of 10 test runs exhausted. The result is incomplete.',
      sequence: undefined,
      replay: undefined,
    });
    manifest.result = {
      orderSource: 'baseline',
      order: ['src/a.test.ts', 'src/m.test.ts', 'src/z.test.ts'],
      victim: 'src/z.test.ts',
      target: ['leaks'],
      partial: ['src/a.test.ts', 'src/m.test.ts'],
      candidates: [],
      runs: 10,
      experiments: 7,
    };
    const html = renderReport(manifest, makeJournal(), { reportDir: '/proj', includeLogs: false });
    expect(html).toContain('Partial result (incomplete)');
    expect(html).toContain('not</strong> verified as minimal');
    expect(html).toContain('Run budget of 10 test runs exhausted');
    expect(html).not.toContain('<h2>Minimal reproduction</h2>');
  });

  it('handles a running capsule without a result', () => {
    const manifest = makeManifest({
      status: 'running',
      message: 'Investigation started.',
      result: undefined,
      sequence: undefined,
      replay: undefined,
      warnings: [],
    });
    const html = renderReport(manifest, [], { reportDir: '/proj', includeLogs: false });
    expect(html).toContain('running');
    expect(html).toContain('Investigation started.');
    expect(html).not.toContain('Verification');
    expect(html).not.toContain('Victim candidates');
  });

  it('notes when file isolation was disabled via --no-isolate', () => {
    const manifest = makeManifest();
    manifest.options.isolate = false;
    const html = renderReport(manifest, makeJournal(), { reportDir: '/proj', includeLogs: false });
    expect(html).toContain('with file isolation disabled via --no-isolate');
    expect(html).not.toContain("with the project's own configuration");
  });
});
