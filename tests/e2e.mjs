// Browser tests: serve the app, drive real Chrome, check flows, screenshots, overflow.
// Run: npm run e2e            (all suites)      node tests/e2e.mjs v1   (one suite)
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { startServer, launch, makeTester, root } from './lib.mjs';

const only = process.argv[2];
const suites = readdirSync(join(root, 'tests')).filter(f => /^e2e-.+\.mjs$/.test(f)).sort()
  .filter(f => !only || f.includes(only));
const server = await startServer();
const t = makeTester();
// a fresh browser per suite: the heavy engines (Office, video, models) of earlier suites do not pile up in one
// browser process; a suite that crashes the browser is counted as a failure and the next suites still run
try {
  for (const f of suites) {
    process.stdout.write(`\n${f} `);
    const browser = await launch();
    try {
      const mod = await import(`./${f}`);
      await mod.default({ browser, ...t });
    } catch (e) {
      await t.test(`${f}: suite ran to the end`, () => { throw e; });
    } finally {
      await browser.close().catch(() => {});
    }
  }
} finally {
  server.stop();
}
process.exit(t.report() ? 1 : 0);
