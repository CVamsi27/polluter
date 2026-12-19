import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const srcDir = path.resolve(fileURLToPath(new URL('../../src', import.meta.url)));

/** Module boundaries from docs/spec.md: layer -> layers it may import from. */
const ALLOWED: Record<string, string[]> = {
  core: ['core'],
  'runner-vitest': ['runner-vitest', 'core'],
  capsule: ['capsule', 'core'],
  report: ['report', 'capsule'],
  cli: ['cli', 'core', 'runner-vitest', 'capsule', 'report'],
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** Return cross-layer relative imports, including type-only and dynamic imports. */
function relativeImports(source: string): string[] {
  const specifiers: string[] = [];
  const patterns = [/\bfrom\s+['"](\.[^'"]+)['"]/g, /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g, /\bimport\s+['"](\.[^'"]+)['"]/g];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.push(match[1]!);
  }
  return specifiers;
}

describe('module boundaries', () => {
  it('keeps each layer importing only the layers allowed by the spec', () => {
    const violations: string[] = [];
    for (const file of sourceFiles(srcDir)) {
      const relative = path.relative(srcDir, file).split(path.sep).join('/');
      const layer = relative.split('/')[0]!;
      const allowed = ALLOWED[layer];
      expect(allowed, `unknown layer ${layer}`).toBeDefined();
      const source = readFileSync(file, 'utf8');
      for (const specifier of relativeImports(source)) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(relative), specifier));
        if (target.startsWith('..')) {
          violations.push(`${relative}: escapes src via ${specifier}`);
          continue;
        }
        const targetLayer = target.split('/')[0]!;
        if (!allowed!.includes(targetLayer)) {
          violations.push(`${relative}: ${layer} may not import ${targetLayer} (${specifier})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('core has no imports outside core or Node built-ins', () => {
    const violations: string[] = [];
    for (const file of sourceFiles(path.join(srcDir, 'core'))) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
        const specifier = match[1]!;
        if (!specifier.startsWith('./') && !specifier.startsWith('node:')) {
          violations.push(`${path.basename(file)}: ${specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
