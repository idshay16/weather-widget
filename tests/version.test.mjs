import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

test('one cache-busting version on every local script and style', () => {
  const root = new URL('..', import.meta.url);
  const files = ['index.html', ...readdirSync(new URL('js/', root)).filter(f => f.endsWith('.js')).map(f => 'js/' + f)];
  const versions = new Set(), unversioned = [];
  for (const f of files) {
    const s = readFileSync(new URL(f, root), 'utf8');
    for (const m of s.matchAll(/(?:(?:src|href)="(?:js|css)\/[\w.-]+\.(?:js|css)|from '\.\/[\w.-]+\.js)(\?v=([\w-]+))?["']/g)) {
      if (m[2]) versions.add(m[2]); else unversioned.push(f + ': ' + m[0]);
    }
  }
  assert.deepEqual(unversioned, [], 'run node tools/bump-version.mjs');
  assert.equal(versions.size, 1, 'mixed versions: ' + [...versions].join(', '));
});
