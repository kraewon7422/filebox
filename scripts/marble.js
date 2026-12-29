// Procedural white marble (Carrara-like): thin warm-grey veins that branch, fade in and out.
export function marble(W, H, seed = 7) {
  // gradient noise (2D Perlin) with a seeded permutation
  const P = new Uint8Array(512);
  let s = seed >>> 0 || 1;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const perm = [...Array(256).keys()];
  for (let i = 255; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [perm[i], perm[j]] = [perm[j], perm[i]]; }
  for (let i = 0; i < 512; i++) P[i] = perm[i & 255];
  const G = [[1, 1], [-1, 1], [1, -1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1]];
  const fade = t => t * t * t * (t * (t * 6 - 15) + 10);
  const noise = (x, y) => {
    const X = Math.floor(x), Y = Math.floor(y), xf = x - X, yf = y - Y, xi = X & 255, yi = Y & 255;
    const g = (i, j, dx, dy) => { const v = G[P[P[i] + j] & 7]; return v[0] * dx + v[1] * dy; };
    const u = fade(xf), v = fade(yf);
    const a = g(xi, yi, xf, yf), b = g(xi + 1, yi, xf - 1, yf), c = g(xi, yi + 1, xf, yf - 1), d = g(xi + 1, yi + 1, xf - 1, yf - 1);
    return (a + u * (b - a)) + v * ((c + u * (d - c)) - (a + u * (b - a)));
  };
  const fbm = (x, y, o) => { let t = 0, a = 0.5, f = 1; for (let i = 0; i < o; i++) { t += a * noise(x * f, y * f); f *= 2.03; a *= 0.5; } return t; };
  const smooth = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
  const fam = [ // angle of the normal (rad), spacing (px), warp (in spacings), width, strength, presence scale
    // v12: denser and finer: two main vein families, then thinner and thinner ones down to hairlines
    { a: 0.82, sp: 240, warp: 0.60, w: 0.013, k: 0.74, pres: 460, ofs: 0 },
    { a: 0.70, sp: 115, warp: 0.70, w: 0.009, k: 0.42, pres: 280, ofs: 50 },
    { a: 1.25, sp: 160, warp: 0.75, w: 0.007, k: 0.30, pres: 220, ofs: 90 },
    { a: 0.30, sp: 90, warp: 0.85, w: 0.008, k: 0.2, pres: 170, ofs: 130 },
    { a: 2.05, sp: 58, warp: 0.95, w: 0.009, k: 0.13, pres: 120, ofs: 170 },
    { a: 0.95, sp: 37, warp: 1.10, w: 0.011, k: 0.08, pres: 90, ofs: 210 },
  ];
  const img = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let ink = 0;
    for (const f of fam) {
      const d = (x * Math.cos(f.a) + y * Math.sin(f.a)) / f.sp + f.warp * fbm(x / 700 + f.ofs, y / 700 + f.ofs, 3) + 0.07 * fbm(x / 70 + f.ofs, y / 70, 3) + 0.018 * fbm(x / 14, y / 14 + f.ofs, 2);
      const v = Math.abs(Math.sin(d * Math.PI));
      const line = 1 - smooth(0, f.w * (0.6 + 0.8 * (fbm(x / 90 + f.ofs, y / 90, 2) + 0.5)), v);
      const pres = smooth(-0.22, 0.12, fbm(x / f.pres + 7 + f.ofs, y / f.pres + 3, 3)); // veins fade in and out
      const halo = 1 - smooth(0, f.w * 9, v); // soft grey cloud along a vein
      ink = Math.max(ink, line * pres * f.k, halo * pres * f.k * 0.22);
    }
    const cloud = 0.03 * (fbm(x / 260 + 40, y / 260, 4) + 0.5); // faint grey haze
    const warm = Math.max(0, fbm(x / 420 + 11, y / 420 + 5, 4) + 0.15); // ivory drifts: slightly warmer patches
    const i = (y * W + x) * 4;
    // ivory stone (not paper white); warm grey veins with a hint of taupe
    const w = Math.min(1, warm * 1.6);
    const base = [247 - 3 * w, 243 - 5 * w, 234 - 10 * w], vein = [116, 106, 94];
    const t = Math.min(1, ink + cloud);
    img[i] = base[0] + (vein[0] - base[0]) * t;
    img[i + 1] = base[1] + (vein[1] - base[1]) * t;
    img[i + 2] = base[2] + (vein[2] - base[2]) * t;
    img[i + 3] = 255;
  }
  return img;
}
