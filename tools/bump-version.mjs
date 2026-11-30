// Stamps one version on every local script/style reference, so browsers fetch fresh files after each deploy
// (GitHub Pages lets browsers cache files for up to 10 minutes). Run before committing: node tools/bump-version.mjs
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
const root = new URL('..', import.meta.url);
const v = process.argv[2] || new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
const files = ['index.html', ...readdirSync(new URL('js/', root)).filter(f => f.endsWith('.js')).map(f => 'js/' + f)];
for (const f of files) {
  const url = new URL(f, root);
  const s = readFileSync(url, 'utf8');
  // relative .js/.css references only (not vendor files, not external URLs)
  const out = s.replace(/((?:src|href)="(?:js|css)\/[\w.-]+\.(?:js|css)|from '\.\/[\w.-]+\.js)(\?v=[\w-]+)?(["'])/g, `$1?v=${v}$3`);
  if (out !== s) writeFileSync(url, out);
}
console.log('version', v);
