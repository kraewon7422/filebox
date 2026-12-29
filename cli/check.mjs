// Checks the command line and the MCP server end to end, on this repository's copy of the app (--local):
//   node cli/check.mjs            (after npm ci + npm run vendor + npm run samples in the repository, npm install in cli/)
//   node cli/check.mjs --site     the same against the published site (needs internet)
import { execFile } from 'node:child_process';
import { mkdtempSync, existsSync, statSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = dirname(fileURLToPath(import.meta.url));
const S = resolve(here, '..', 'samples', 'generated');
const P = resolve(here, '..', 'samples', 'public');
const where = process.argv.includes('--site') ? [] : ['--local'];
const out = mkdtempSync(join(tmpdir(), 'filebox-check-'));
let pass = 0, fail = 0;
const check = (cond, msg) => { if (cond) { pass++; console.log(`✓ ${msg}`); } else { fail++; console.log(`✗ ${msg}`); } };

const cli = args => new Promise(res => execFile(process.execPath, [join(here, 'filebox.mjs'), ...args, ...where, '-q'], { maxBuffer: 1 << 24, timeout: 600000 },
  (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));

try {
  // ── command line ──
  let r = await cli(['tools', '--json']);
  const tools = JSON.parse(r.stdout);
  check(r.code === 0 && tools.length > 40 && tools.some(t => t.id === 'hwp-to-pdf'), `tools: ${tools.length} listed`);
  r = await cli(['tools', join(S, 'office.docx'), '--json']);
  const forDocx = JSON.parse(r.stdout).map(t => t.id);
  check(forDocx.includes('office-to-pdf') && !forDocx.includes('hwp-to-pdf'), `tools for a .docx: ${forDocx.join(', ')}`);
  r = await cli(['info', join(S, 'noext'), join(S, 'img-gps.jpg'), '--json', '--lang', 'en']);
  const info = JSON.parse(r.stdout);
  check(info[0].ext === 'pdf' && info[0].flags.some(f => /extension|확장자/i.test(f)), `info: a file without extension is a PDF (${info[0].flags.join('; ')})`);
  check(info[1].flags.some(f => /GPS/.test(f)), `info: GPS location in the photo flagged (${info[1].flags.join('; ')})`);
  r = await cli(['hwp-to-pdf', join(P, 'hwp', 'dist.hwp'), '-o', out, '--json']);
  let saved = JSON.parse(r.stdout || '[]');
  check(r.code === 0 && saved.length === 1 && readFileSync(saved[0].path).subarray(0, 5).toString() === '%PDF-', `hwp-to-pdf: ${saved[0]?.size} B PDF`);
  r = await cli(['unpack', join(S, 'zip-password-1234.zip'), '-p', '1234', '-o', out, '--json']);
  saved = JSON.parse(r.stdout || '[]');
  check(r.code === 0 && saved.length === 2 && saved.every(s => existsSync(s.path) && statSync(s.path).size === s.size), `unpack with a password: ${saved.map(s => s.name).join(', ')}`);
  r = await cli(['unpack', join(S, 'zip-password-1234.zip'), '-p', 'nope', '-o', out]);
  check(r.code === 1 && r.stderr.split('\n').filter(Boolean).length === 1, `wrong password: exit 1, one line (${r.stderr.trim()})`);
  r = await cli(['img-convert', join(S, 'img.png'), '-s', 'format=webp', '-s', 'maxSide=64', '-o', out, '--json']);
  saved = JSON.parse(r.stdout || '[]');
  check(r.code === 0 && saved[0]?.name.endsWith('.webp') && readFileSync(saved[0].path).subarray(8, 12).toString() === 'WEBP', `img-convert with settings: ${saved[0]?.name}`);
  r = await cli(['img-convert', join(S, 'img.png'), '-s', 'format=nope', '-o', out]);
  check(r.code === 1 && /one of/.test(r.stderr), `a wrong setting value is refused (${r.stderr.trim()})`);
  r = await cli(['hwp-to-pdf', join(S, 'img.png'), '-o', out]);
  check(r.code === 1 && /does not take/.test(r.stderr), 'a tool that does not take the file is refused');

  // ── MCP server ──
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(here, 'filebox.mjs'), 'mcp', ...where], stderr: 'pipe' });
  const client = new Client({ name: 'filebox-check', version: '1' });
  await client.connect(transport);
  const listed = (await client.listTools()).tools.map(t => t.name).sort();
  check(JSON.stringify(listed) === JSON.stringify(['filebox_inspect', 'filebox_run', 'filebox_tools']), `mcp: tools ${listed.join(', ')}`);
  let res = await client.callTool({ name: 'filebox_tools', arguments: { files: [join(S, 'pii-scan.pdf')] } });
  const mcpTools = JSON.parse(res.content[0].text);
  check(mcpTools.some(t => t.id === 'ocr') && mcpTools.find(t => t.id === 'ocr').settings.some(s => s.key === 'engine'), `mcp: tools for a scanned PDF include ocr (${mcpTools.length})`);
  check(/[A-Za-z]/.test(mcpTools.find(t => t.id === 'ocr').title) && !/[가-힣]/.test(mcpTools.find(t => t.id === 'ocr').title), `mcp: names in English ("${mcpTools.find(t => t.id === 'ocr').title}")`);
  res = await client.callTool({ name: 'filebox_inspect', arguments: { files: [join(S, 'office.docx')] } });
  check(JSON.parse(res.content[0].text)[0].ext === 'docx', 'mcp: inspect');
  res = await client.callTool({ name: 'filebox_run', arguments: { tool: 'ocr', files: [join(S, 'pii-scan.pdf')], settings: { output: 'txt' }, out_dir: out } });
  const text = res.content.map(c => c.text).join('\n');
  check(!res.isError && /홍길동/.test(text) && /010-1234-5678/.test(text), 'mcp: OCR text comes back in the answer');
  res = await client.callTool({ name: 'filebox_run', arguments: { tool: 'redact', files: [join(S, 'pii-text.pdf')], out_dir: out } });
  const red = res.isError ? null : JSON.parse(res.content[0].text);
  check(red?.length === 1 && existsSync(red[0].path), `mcp: redaction saved ${red?.[0]?.name}`);
  res = await client.callTool({ name: 'filebox_run', arguments: { tool: 'nope', files: [join(S, 'img.png')] } });
  check(res.isError && /unknown tool/.test(res.content[0].text), 'mcp: a wrong tool is an error answer, the server lives on');
  res = await client.callTool({ name: 'filebox_inspect', arguments: { files: [join(S, 'img.png')] } });
  check(!res.isError, 'mcp: next call after an error works');
  await client.close();
} finally {
  rmSync(out, { recursive: true, force: true });
}
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
