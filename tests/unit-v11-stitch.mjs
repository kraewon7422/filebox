// v11: screenshot stitching on synthetic shots of a tall page (fixed status bar + input bar, blank gaps, noise).
export default async function ({ test, eq, ok }) {
  const S = await import('../js/core/stitch.js');
  const W = 90;
  // a tall page: "text lines" of random grey dots, separated by blank gaps (like a chat)
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const PAGE = 3200, page = new Uint8ClampedArray(W * PAGE * 4).fill(255);
  for (let y = 0; y < PAGE; y++) {
    const inLine = (y % 37) < 22; // 22 rows of text, 15 blank
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, v = inLine && rnd() < 0.35 ? Math.floor(rnd() * 160) : 255;
      page[i] = page[i + 1] = page[i + 2] = v; page[i + 3] = 255;
    }
  }
  const TOP = 50, BOT = 70, H = 700, BODY = H - TOP - BOT;
  const bar = (y, kind) => kind === 'top' ? (y % 10 < 5 ? 40 : 200) : (y % 14 < 7 ? 90 : 230);
  /** a screenshot showing page rows [s, s + BODY) between the bars; noise ± n; a "clock" in the status bar changes per shot */
  const shot = (s, n = 0, clock = 0, fab = false, H = 700, typed = false) => {
    const d = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let v = y < TOP ? bar(y, 'top') : y >= H - BOT ? bar(H - y, 'bot') : page[((s + y - TOP) * W + x) * 4];
      if (y < TOP && y > 10 && y < 30 && x > 70) v = (clock * 37) % 255; // the clock changes between shots
      if (typed && y >= H - BOT + 20 && y < H - BOT + 40 && x > 10 && x < 50) v = (x * 7) % 200; // text in the input box
      if (fab && y >= H - BOT - 60 && y < H - BOT - 20 && x >= 60 && x < 80) v = 30; // a floating button
      if (n) v += Math.round((rnd() - 0.5) * 2 * n);
      d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
    }
    return { width: W, height: H, data: d };
  };
  /** stack the plan's pieces → grey rows */
  const compose = (shots, plan) => {
    const rows = [];
    for (const p of plan.pieces) for (let y = p.y0; y < p.y1; y++) rows.push(shots[p.img].data.slice(y * W * 4, (y + 1) * W * 4));
    return rows;
  };
  const expectRows = last => {
    const rows = [], s0 = shot(0);
    for (let y = 0; y < TOP; y++) rows.push(s0.data.slice(y * W * 4, (y + 1) * W * 4));
    for (let y = 0; y < last + BODY; y++) rows.push(page.slice(y * W * 4, (y + 1) * W * 4));
    return rows;
  };
  const sameRows = (a, b, from, to) => { for (let y = from; y < to; y++) for (let x = 0; x < W * 4; x += 4) if (Math.abs(a[y][x] - b[y][x]) > 12) return `row ${y}`; return true; };

  await test('stitch: exact shots → the page, bars once, every scroll amount right', () => {
    const starts = [0, 333, 700, 1111, 1500];
    const shots = starts.map((s, i) => shot(s, 0, i));
    const plan = S.stitchPlan(shots.map(S.rowProfiles));
    eq(plan.joins.map(j => j.d), starts.slice(1).map((s, i) => s - starts[i]));
    ok(plan.joins.every(j => j.bottom >= BOT && j.bottom < BOT + 15), 'bottom bar (blank rows beside it may join it): ' + plan.joins.map(j => j.bottom));
    ok(plan.joins.every(j => j.top >= 10 && j.top <= TOP), 'top bar found (the clock part changes): ' + plan.joins.map(j => j.top));
    const got = compose(shots, plan), want = expectRows(1500);
    eq(got.length, want.length + BOT, 'height = top bar + page part + bottom bar');
    eq(sameRows(got, want, TOP, want.length), true, 'page rows');
    const last = shots[shots.length - 1];
    for (let y = 0; y < BOT; y++) eq(got[want.length + y].join(), last.data.slice((H - BOT + y) * W * 4, (H - BOT + y + 1) * W * 4).join(), 'bottom bar row ' + y);
  });

  await test('stitch: noisy (JPEG-like ± 3) shots still find the same scrolls', () => {
    const starts = [0, 400, 870];
    const shots = starts.map((s, i) => shot(s, 3, i));
    const plan = S.stitchPlan(shots.map(S.rowProfiles));
    eq(plan.joins.map(j => j.d), [400, 470]);
  });

  await test('stitch: no overlap → the next shot is added whole, and the join says so', () => {
    const shots = [shot(0), shot(1800)];
    const plan = S.stitchPlan(shots.map(S.rowProfiles));
    eq(plan.joins[0].d, null);
    const B = plan.joins[0].bottom;
    eq(plan.pieces.map(p => [p.img, p.y0, p.y1]), [[0, 0, H - B], [1, plan.joins[0].top, H - B], [1, H - B, H]]);
  });

  await test('stitch: scrolled by less than a text line (mostly the same screen)', () => {
    const shots = [shot(100), shot(108)];
    eq(S.stitchPlan(shots.map(S.rowProfiles)).joins[0].d, 8);
  });

  await test('stitch: a chance-matching bar on one join does not shift the next piece', () => {
    const fake = (rows) => ({ height: rows.length, p: Float32Array.from(rows.flatMap(v => Array(S.BINS).fill(v))), ink: Uint8Array.from(rows.map(v => v === 255 ? 0 : 1)) });
    // three 'shots' of a 1-D page; pieces must reproduce it whatever bars the joins report
    const page = Array.from({ length: 400 }, (_, i) => (i * 37) % 200);
    const sh = s0 => fake(page.slice(s0, s0 + 100));
    const plan = S.stitchPlan([sh(0), sh(60), sh(130)]);
    const rows = []; const shots = [0, 60, 130];
    for (const pc of plan.pieces) for (let y = pc.y0; y < pc.y1; y++) rows.push(page[shots[pc.img] + y]);
    eq(rows, page.slice(0, 230));
  });

  await test('stitch: a floating button is shown once (last shot) and the text under it comes back', () => {
    const starts = [0, 300, 640];
    const shots = starts.map((s0, i) => shot(s0, 0, i, true));
    const plan = S.stitchPlan(shots.map(S.rowProfiles));
    eq(plan.joins.map(j => j.d), [300, 340]);
    const rows = [];
    for (const pc of plan.pieces) for (let y = pc.y0; y < pc.y1; y++) {
      const r = shots[pc.img].data.slice(y * W * 4, (y + 1) * W * 4);
      for (const q of pc.patches || []) if (y >= q.y0 && y < q.y1) {
        const x0 = Math.floor(q.b0 * W / S.BINS), x1 = Math.ceil((q.b1 + 1) * W / S.BINS), sy = q.sy + y - q.y0;
        r.set(shots[q.img].data.slice((sy * W + x0) * 4, (sy * W + x1) * 4), x0 * 4);
      }
      rows.push(r);
    }
    const want = expectRows(640);
    // page rows above the last screen: exactly the page (no button copies left)
    const lastTop = TOP + 640;
    eq(sameRows(rows, want, TOP, lastTop), true, 'rows above the last screen');
    const dark = rows.slice(lastTop).filter(r => { let k = 0; for (let x = 60; x < 80; x++) if (r[x * 4] === 30) k++; return k === 20; }).length;
    eq(dark, 40, 'the last screen keeps its button');
  });

  const build = (shots, plan) => {
    const rows = [];
    for (const pc of plan.pieces) for (let y = pc.y0; y < pc.y1; y++) {
      const r = shots[pc.img].data.slice(y * W * 4, (y + 1) * W * 4);
      for (const q of pc.patches || []) if (y >= q.y0 && y < q.y1) {
        const x0 = Math.floor(q.b0 * W / S.BINS), x1 = Math.ceil((q.b1 + 1) * W / S.BINS), sy = q.sy + y - q.y0;
        r.set(shots[q.img].data.slice((sy * W + x0) * 4, (sy * W + x1) * 4), x0 * 4);
      }
      rows.push(r);
    }
    return rows;
  };

  await test('stitch: the same screen shot twice adds nothing', () => {
    const shots = [shot(0, 0, 1), shot(300, 0, 2), shot(300, 0, 3)];
    const plan = S.stitchPlan(shots.map(S.rowProfiles));
    eq(plan.joins.map(j => j.d), [300, 0]);
    const rows = build(shots, plan), want = expectRows(300);
    eq(rows.length, want.length + BOT);
    eq(sameRows(rows, want, TOP, want.length), true);
  });

  await test('stitch: a different input bar on the last shot (typed text) loses no rows', () => {
    const shots = [shot(0), shot(300), shot(600, 0, 0, false, 700, true)];
    const plan = S.stitchPlan(shots.map(S.rowProfiles));
    eq(plan.joins.map(j => j.d), [300, 300]);
    const rows = build(shots, plan), want = expectRows(600);
    eq(rows.length, want.length + BOT, 'height');
    eq(sameRows(rows, want, TOP, want.length), true, 'page rows');
  });

  await test('stitch: a taller shot in the middle still finds its bars and joins exactly', () => {
    const shots = [shot(0), shot(250, 0, 0, false, 760), shot(560)];
    const plan = S.stitchPlan(shots.map(S.rowProfiles));
    eq(plan.joins.map(j => j.d), [250, 310]);
    const rows = build(shots, plan), want = expectRows(560);
    eq(rows.length, want.length + BOT, 'height');
    eq(sameRows(rows, want, TOP, want.length), true, 'page rows');
  });

  await test('stitch: a last scroll shorter than the floating button still clears the button above', () => {
    const starts = [0, 300, 320];
    const shots = starts.map((s0, i) => shot(s0, 0, i, true));
    const plan = S.stitchPlan(shots.map(S.rowProfiles));
    eq(plan.joins.map(j => j.d), [300, 20]);
    const rows = build(shots, plan), want = expectRows(320);
    eq(sameRows(rows, want, TOP, TOP + 320), true, 'rows above the last screen');
  });
}
