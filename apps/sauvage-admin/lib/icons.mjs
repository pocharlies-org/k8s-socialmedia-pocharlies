// Iconos Phosphor (MIT) de la maqueta, incrustados en el HTML.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const iconsDir = join(here, '..', 'icons');
const ICONS = {};
for (const file of readdirSync(iconsDir)) {
  if (!file.endsWith('.svg')) continue;
  ICONS[file.slice(0, -4)] = readFileSync(join(iconsDir, file), 'utf8').trim();
}

export function icon(name) {
  const svg = ICONS[name];
  if (!svg) return '';
  return `<span class="ico" aria-hidden="true">${svg}</span>`;
}
