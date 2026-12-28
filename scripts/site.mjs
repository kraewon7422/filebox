// Copies exactly the files the app serves (the same allowlist as the share server) into one folder:
//   node scripts/site.mjs _site
// Used by .github/workflows/pages.yml and by tests/e2e-deploy.mjs.
import { readdirSync, statSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PUBLIC } from '../server/share.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, process.argv[2] || '_site');
rmSync(out, { recursive: true, force: true });
let n = 0, bytes = 0;
const walk = d => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    const rel = relative(root, p).replace(/\\/g, '/');
    if (/^(node_modules|\.git|_site|tests|samples|bench)(\/|$)/.test(rel)) continue;
    const st = statSync(p);
    if (st.isDirectory()) { walk(p); continue; }
    if (!PUBLIC.some(re => re.test(rel))) continue;
    mkdirSync(dirname(join(out, rel)), { recursive: true });
    copyFileSync(p, join(out, rel));
    n++; bytes += st.size;
  }
};
walk(root);
console.log(`site: ${n} files, ${(bytes / 2 ** 20).toFixed(1)} MB → ${relative(root, out) || '.'}`);
