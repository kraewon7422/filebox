// Guard: every app file must be in the service worker's precache list, or offline use breaks.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export default async function ({ test, eq, root }) {
  await test('sw.js precaches every js/ file', async () => {
    const sw = readFileSync(join(root, 'sw.js'), 'utf8');
    const listed = new Set([...sw.matchAll(/'(js\/[^']+)'/g)].map(m => m[1]));
    const files = [];
    const walk = d => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(relative(root, p).replace(/\\/g, '/')); } };
    walk(join(root, 'js'));
    const want = files.filter(f => /\.(js|mjs|py)$/.test(f));
    eq(want.filter(f => !listed.has(f)), [], 'missing from sw.js APP');
    eq([...listed].filter(f => !want.includes(f)), [], 'listed but missing on disk');
  });
}
