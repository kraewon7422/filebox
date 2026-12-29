// Build-time patch for the person model (ormbg, Apache-2.0): set ceil_mode = 0 on every MaxPool node.
// WebGPU in onnxruntime-web does not implement ceil_mode padding yet, and with the model's fixed 1024×1024 input every
// pool sees an even size, where ceil_mode changes nothing (checked: identical output, max difference 0.0).
// The ONNX file is a protobuf; the value 1 → 0 is one varint byte, so it is changed in place without re-encoding.

function varint(b, p) {
  let v = 0, mul = 1;
  for (;;) {
    const x = b[p++];
    v += (x & 0x7f) * mul;
    if (x < 0x80) return [v, p];
    mul *= 128;
  }
}

/** fields of one message in b[start, end): [{ field, wt, at (value start), end, valueAt? }] */
function fields(b, start, end) {
  const out = [];
  let p = start;
  while (p < end) {
    let key;
    [key, p] = varint(b, p);
    const field = Math.floor(key / 8), wt = key & 7;
    if (wt === 0) { const at = p; [, p] = varint(b, p); out.push({ field, wt, at, end: p }); }
    else if (wt === 1) { out.push({ field, wt, at: p, end: p + 8 }); p += 8; }
    else if (wt === 2) { let len; [len, p] = varint(b, p); out.push({ field, wt, at: p, end: p + len }); p += len; }
    else if (wt === 5) { out.push({ field, wt, at: p, end: p + 4 }); p += 4; }
    else throw new Error(`onnx patch: wire type ${wt} at ${p}`);
  }
  if (p !== end) throw new Error('onnx patch: message overruns its length');
  return out;
}

const text = (b, f) => new TextDecoder().decode(b.subarray(f.at, f.end));

/** Patches bytes in place; returns how many MaxPool ceil_mode attributes were changed from 1 to 0. */
export function noCeilMode(bytes) {
  let changed = 0;
  // ModelProto.graph = 7; GraphProto.node = 1; NodeProto.op_type = 4, .attribute = 5; AttributeProto.name = 1, .i = 3
  for (const g of fields(bytes, 0, bytes.length).filter(f => f.field === 7 && f.wt === 2)) {
    for (const node of fields(bytes, g.at, g.end).filter(f => f.field === 1 && f.wt === 2)) {
      const nf = fields(bytes, node.at, node.end);
      const op = nf.find(f => f.field === 4 && f.wt === 2);
      if (!op || text(bytes, op) !== 'MaxPool') continue;
      for (const a of nf.filter(f => f.field === 5 && f.wt === 2)) {
        const af = fields(bytes, a.at, a.end);
        const name = af.find(f => f.field === 1 && f.wt === 2);
        const i = af.find(f => f.field === 3 && f.wt === 0);
        if (name && text(bytes, name) === 'ceil_mode' && i && i.end - i.at === 1 && bytes[i.at] === 1) { bytes[i.at] = 0; changed++; }
      }
    }
  }
  return changed;
}

/** a model's metadata value (ModelProto.metadata_props = 14: StringStringEntryProto key = 1, value = 2), or null */
export function onnxMeta(bytes, key) {
  for (const m of fields(bytes, 0, bytes.length).filter(f => f.field === 14 && f.wt === 2)) {
    const mf = fields(bytes, m.at, m.end);
    const k = mf.find(f => f.field === 1 && f.wt === 2), v = mf.find(f => f.field === 2 && f.wt === 2);
    if (k && text(bytes, k) === key) return v ? text(bytes, v) : '';
  }
  return null;
}
