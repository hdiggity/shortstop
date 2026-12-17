// Bundle the reviewed shared styles into the primary gate-readable stylesheet.
import { readFileSync, writeFileSync } from 'node:fs';
const base = new URL('../site/css/', import.meta.url);
const css = ['tokens.css', 'ui.css', 'game.css', 'layouts.css']
  .map((name) => readFileSync(new URL(name, base), 'utf8')).join('\n');
writeFileSync(new URL('arena.css', base), css);
