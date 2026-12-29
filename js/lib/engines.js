// v15: one heavy engine at a time. The big engines (Office, video, background removal, text recognition) each
// hold 0.5–2.5 GB while loaded and stay loaded two minutes after a job, so a tab that used them one after the
// other held them all (soak test, tests/soak.mjs: 7.4 GB) — enough to crash a tab on an 8 GB laptop or a phone.
// Now an engine that starts a job frees the others that are idle; a busy engine is never touched. Going back to
// a tool costs its start again (Office ~4 s, the others ~1 s).
const engines = new Map(); // name → { stop, busy }

/** stop(): free the engine now; busy(): is a job running or queued */
export function register(name, stop, busy) {
  engines.set(name, { stop, busy });
}

/** `name` is about to work: free every other engine that is idle */
export function claim(name) {
  for (const [n, e] of engines) {
    if (n === name) continue;
    let busy = true;
    try { busy = e.busy(); } catch { /* unknown: leave it */ }
    if (!busy) Promise.resolve().then(e.stop).catch(() => {});
  }
}

/** tests: which engines are registered and busy */
export const engineState = () => [...engines].map(([n, e]) => { try { return { name: n, busy: !!e.busy() }; } catch { return { name: n, busy: null }; } });
