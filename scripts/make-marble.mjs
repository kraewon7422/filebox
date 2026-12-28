// Renders the marble theme texture once (scripts/marble.js, our own procedural generator) → assets/marble.webp.
// Run: node scripts/make-marble.mjs   (needs Chrome; the output is committed, so users never run this)
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'scripts', 'marble.js'), 'utf8').replace('export function', 'function');
const browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
const page = await browser.newPage();
const W = 1800, H = 1200;
const b64 = await page.evaluate(async (src, W, H) => {
  const marble = new Function(`${src}; return marble;`)();
  const c = new OffscreenCanvas(W, H);
  c.getContext('2d').putImageData(new ImageData(marble(W, H, 7), W, H), 0, 0);
  const blob = await c.convertToBlob({ type: 'image/webp', quality: 0.86 });
  const b = new Uint8Array(await blob.arrayBuffer());
  let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}, src, W, H);
writeFileSync(join(root, 'assets', 'marble.webp'), Buffer.from(b64, 'base64'));
console.log('assets/marble.webp', Buffer.from(b64, 'base64').length, 'bytes');
await browser.close();
