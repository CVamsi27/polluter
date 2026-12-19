import { mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const markerDir = fileURLToPath(new URL('./.fs-marker', import.meta.url));

/** Every probe starts with a clean marker directory, as a clean checkout would. */
export default function setup(): void {
  rmSync(markerDir, { recursive: true, force: true });
  mkdirSync(markerDir, { recursive: true });
}
