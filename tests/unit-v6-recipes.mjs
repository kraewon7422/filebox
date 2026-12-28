// v6: recipe checking, saving to and reading from JSON, and the step runner (no browser needed:
// the runner is driven with stand-in tools).
export default async function ({ test, eq, ok, throws }) {
  await import('../js/ops/index.js'); // registers every tool
  const R = await import('../js/recipes.js');
  const { OPS } = await import('../js/ops/registry.js');

  await test('recipes: the example uses only tools that exist; screen-only and password tools are left out', async () => {
    const r = R.cleanRecipe(R.EXAMPLE);
    eq(r.steps.map(s => s.op), ['unpack', 'hwp-to-pdf', 'pdf-merge', 'pdf-compress']);
    eq(r.steps[3].params.targetMB, 10);
    const ids = R.stepOps().map(o => o.id);
    ok(!ids.includes('pdf-sign'), 'pdf-sign has only a screen');
    ok(!ids.includes('pdf-lock'), 'pdf-lock needs a password');
    ok(ids.includes('pdf-organize') && ids.includes('pdf-merge'));
  });

  await test('recipes: settings are checked and coerced; passwords are never kept; empty = default', async () => {
    const r = R.cleanRecipe({ name: '  테스트  ', steps: [
      { op: 'pdf-compress', params: { targetMB: '99999', gray: 'true', bogus: 1 } },
      { op: 'unpack', params: { password: 'secret', skipDanger: false } },
      { op: 'video-convert', params: { format: 'avi', height: '720' } },
      { op: 'pdf-compress', params: { targetMB: '' } },
    ] });
    eq(r.name, '테스트');
    eq(r.steps[0].params.targetMB, 2000, 'clamped to the maximum');
    eq(r.steps[0].params.gray, true);
    ok(!('bogus' in r.steps[0].params));
    eq(r.steps[1].params.password, '', 'password dropped');
    eq(r.steps[1].params.skipDanger, false, 'kept when made here');
    eq(r.steps[2].params.format, 'mp4', 'unknown choice → default');
    eq(r.steps[2].params.height, '720');
    eq(r.steps[3].params.targetMB, 10, 'an emptied number is the default, not the minimum');
  });

  await test('recipes: bad recipes are refused with a readable reason', async () => {
    await throws(() => R.cleanRecipe({ name: '', steps: [{ op: 'unpack' }] }), /이름/);
    await throws(() => R.cleanRecipe({ name: 'x', steps: [] }), /단계가 없/);
    await throws(() => R.cleanRecipe({ name: 'x', steps: [{ op: 'rm-rf' }] }), /찾지 못했/);
    await throws(() => R.cleanRecipe({ name: 'x', steps: [{ op: 'pdf-sign' }] }), /찾지 못했/);
    await throws(() => R.cleanRecipe({ name: 'x', steps: [{ op: 'pdf-lock' }] }), /찾지 못했/);
    await throws(() => R.cleanRecipe({ name: 'x', steps: Array.from({ length: 13 }, () => ({ op: 'unpack' })) }), /12개/);
    await throws(() => R.cleanRecipe({ name: { toString: 1 }, steps: [{ op: 'unpack' }] }), /이름/);
    await throws(() => R.cleanRecipe({ name: 'x', steps: [{ op: 'x'.repeat(5000) }] }), /x{40}…"/);
    const odd = R.cleanRecipe({ name: 'x', steps: [{ op: 'pdf-watermark', params: 'x' }, { op: 'pdf-watermark', params: { text: { toString: 1 } } }] });
    eq(odd.steps.length, 2, 'odd settings fall back to defaults');
  });

  await test('recipes: JSON round trip; imported files always skip dangerous files', async () => {
    const r = R.cleanRecipe(R.EXAMPLE);
    eq(R.fromJson(R.toJson(r)), r);
    await throws(() => R.fromJson('{nope'), /JSON/);
    await throws(() => R.fromJson('{"name":"x","steps":[]}'), /레시피 파일이 아니/);
    await throws(() => R.fromJson('[1]'), /레시피 파일이 아니/);
    const risky = R.fromJson(JSON.stringify({ format: 'filebox-recipe', version: 1, name: 'r', steps: [{ op: 'unpack', params: { skipDanger: false } }] }));
    eq(risky.steps[0].params.skipDanger, true);
  });

  await test('recipes: storage keeps entries it cannot read and backs up a broken store', async () => {
    const store = new Map();
    globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
    try {
      store.set('filebox-recipes', '{broken');
      const a = R.loadRecipes();
      eq(a.list.length, 1, 'example shown');
      eq(store.get('filebox-recipes-backup'), '{broken');
      const old = { name: 'old', steps: [{ op: 'renamed-tool' }] };
      store.set('filebox-recipes', JSON.stringify([R.cleanRecipe(R.EXAMPLE), old]));
      const b = R.loadRecipes();
      eq([b.list.length, b.kept.length], [1, 1]);
      R.saveRecipes([], b.kept);
      eq(JSON.parse(store.get('filebox-recipes')), [old], 'unreadable entry survives a save');
      globalThis.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
      await throws(() => R.saveRecipes([]), /저장하지 못했/);
    } finally { delete globalThis.localStorage; }
  });

  // ── the runner, with stand-in tools ──
  const fake = (it, ext, kind = 'document') => ({ name: it, blob: new Blob([it]), det: { ext, kind } });
  const env = () => { const logs = []; return { logs, log: m => logs.push(m), makeCtx: () => ({ progress() {}, log() {}, signal: null }) }; };
  const stub = def => OPS.push({ group: '정리', params: [], recipe: true, ...def, title: def.id });
  const names = outs => outs.map(o => o.name);
  const cleanup = () => { for (let i = OPS.length - 1; i >= 0; i--) if (OPS[i].id.startsWith('t-')) OPS.splice(i, 1); };

  await test('recipes runner: results keep the files\' order; a N→1 step takes the first file\'s place', async () => {
    try {
      stub({ id: 't-conv', accepts: items => items.every(i => i.det.ext === 'hwp'), run: async items => items.map(i => ({ name: i.name.replace('.hwp', '.pdf'), blob: new Blob(['%PDF-1.7']) })) });
      stub({ id: 't-join', accepts: items => items.length >= 2 && items.every(i => i.det.ext === 'pdf' || i.det.kind === 'image'),
        recipeFits: i => i.det.ext === 'pdf' || i.det.kind === 'image',
        run: async items => [{ name: `joined(${items.map(i => i.name).join('+')}).pdf`, blob: new Blob(['%PDF-1.7']) }] });
      const items = [fake('01.hwp', 'hwp'), fake('02.pdf', 'pdf'), fake('notes.txt', 'txt', 'text'), fake('03.jpg', 'jpg', 'image')];
      const out = await R.runRecipe({ name: 'x', steps: [{ op: 't-conv' }, { op: 't-join' }] }, items, env(), null);
      eq(names(out), ['joined(01.pdf+02.pdf+03.jpg).pdf'], 'cover first; the txt passes by and is not a result');
    } finally { cleanup(); }
  });

  await test('recipes runner: one-file tools run per file; a merge with one PDF passes it on', async () => {
    try {
      let calls = 0;
      stub({ id: 't-split', accepts: items => items.length === 1 && items[0].det.ext === 'pdf', run: async ([i]) => { calls++; return [{ name: `${i.name}-a.pdf`, blob: new Blob(['%PDF-1.7']) }]; } });
      stub({ id: 't-join', accepts: items => items.length >= 2, recipeFits: i => i.det.ext === 'pdf', run: async () => [{ name: 'joined.pdf', blob: new Blob(['%PDF-1.7']) }] });
      const e = env();
      const out = await R.runRecipe({ name: 'x', steps: [{ op: 't-split' }] }, [fake('a.pdf', 'pdf'), fake('b.pdf', 'pdf')], e, null);
      eq([calls, names(out)], [2, ['a.pdf-a.pdf', 'b.pdf-a.pdf']]);
      const one = await R.runRecipe({ name: 'x', steps: [{ op: 't-split' }, { op: 't-join' }] }, [fake('a.pdf', 'pdf')], e, null);
      eq(names(one), ['a.pdf-a.pdf'], 'merge skipped, the run goes on');
      ok(e.logs.some(l => l.includes('건너뜀')), 'skip is logged');
      await throws(() => R.runRecipe({ name: 'x', steps: [{ op: 't-split' }] }, [fake('a.txt', 'txt', 'text')], e, null), /어느 단계도/);
    } finally { cleanup(); }
  });

  await test('recipes runner: a failing step is named; a stopped run says stopped', async () => {
    try {
      stub({ id: 't-bad', accepts: () => true, run: async () => { throw new Error('boom'); } });
      await throws(() => R.runRecipe({ name: 'x', steps: [{ op: 't-bad' }] }, [fake('a.pdf', 'pdf')], env(), null), /1\/1 단계: t-bad: boom/);
      const ctrl = new AbortController();
      stub({ id: 't-slow', accepts: () => true, run: async () => { ctrl.abort(); return [{ name: 'late.pdf', blob: new Blob(['x']) }]; } });
      await throws(() => R.runRecipe({ name: 'x', steps: [{ op: 't-slow' }] }, [fake('a.pdf', 'pdf')], env(), ctrl.signal), /멈췄/);
    } finally { cleanup(); }
  });

  await test('recipes v9.5: an older HWP → PDF step with a paper size keeps meaning the text re-flow; new ones default to page layout', () => {
    const old = R.cleanRecipe({ name: 'old', steps: [{ op: 'hwp-to-pdf', params: { pageSize: 'B5' } }] });
    eq([old.steps[0].params.layout, old.steps[0].params.pageSize], ['text', 'B5']);
    const plain = R.cleanRecipe({ name: 'new', steps: [{ op: 'hwp-to-pdf', params: {} }] });
    eq(plain.steps[0].params.layout, 'page');
    const both = R.cleanRecipe({ name: 'both', steps: [{ op: 'hwp-to-pdf', params: { layout: 'page', pageSize: 'B5' } }] });
    eq(both.steps[0].params.layout, 'page', 'an explicit choice wins');
  });
}
