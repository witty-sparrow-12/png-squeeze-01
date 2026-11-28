// Squeeze screenshots into the smallest PNG — a lossless PNG re-encoder for make.fun's
// png-squeeze-01-run-20261127.
//
// For each /input/<id>/image.png (a stored, unfiltered RGBA PNG) it writes the same image to
// /output/<id>/image.png in as few bytes as it can, losslessly: every pixel, including a fully
// transparent pixel's colour, decodes back exactly.
//
// How it beats the house fixed-paeth baseline (RGBA, every row Paeth, zlib level 9):
//   - colour-type reduction: palette (type 3, +tRNS) when the image holds at most 256 colours,
//     grey (0), grey+alpha (4), RGB (2), or a tRNS colour key instead of an alpha channel;
//   - several palette orders (by count, by luminance, by first occurrence), transparent first;
//   - per-row filter search: the five fixed filters, the minimum-sum heuristic, the
//     fewest-distinct-pairs heuristic, and a brute-force choice that deflates each row trial
//     against the 32 KiB before it;
//   - every candidate is screened by a real zlib run at level 6, the finalists are re-weighed
//     at level 9, and the winner is retried with more deflate settings (Z_FILTERED, memLevel 9);
//     the smallest valid file wins.
// The work per image is a fixed list of candidates — never cut by the clock — so two runs of
// the program on the same set write byte-identical outputs.
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG writing

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdrOf(width, height, colourType) {
  const out = new Uint8Array(13);
  const view = new DataView(out.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  out[8] = 8; // bit depth
  out[9] = colourType;
  return out;
}

function pngOf(chunks) {
  let total = 8;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  let at = 8;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------------------------------------------------------------- PNG reading

const BPP = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode a PNG the contest reads (8-bit, non-interlaced, colour types 0/2/3/4/6) to RGBA. */
function decodePng(bytes) {
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  let idatLen = 0;
  let off = 8;
  while (off + 8 <= bytes.length) {
    const len = ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
      height = ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0;
      if (data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error('unsupported PNG header');
      }
      colourType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') break;
    off += 12 + len;
  }
  const joined = new Uint8Array(idatLen);
  let at = 0;
  for (const part of idat) {
    joined.set(part, at);
    at += part.length;
  }
  const raw = inflateSync(joined);
  const bpp = BPP[colourType];
  const stride = width * bpp;
  const samples = new Uint8Array(stride * height);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const rowAt = y * stride;
    const prevAt = rowAt - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[pos++];
      const left = x >= bpp ? samples[rowAt + x - bpp] : 0;
      const up = y > 0 ? samples[prevAt + x] : 0;
      const upLeft = y > 0 && x >= bpp ? samples[prevAt + x - bpp] : 0;
      let out;
      if (filter === 0) out = v;
      else if (filter === 1) out = v + left;
      else if (filter === 2) out = v + up;
      else if (filter === 3) out = v + ((left + up) >> 1);
      else out = v + paeth(left, up, upLeft);
      samples[rowAt + x] = out & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let s = 0, d = 0; s < samples.length; s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
    if (trns !== null && trns.length >= 6) {
      const kr = (trns[0] << 8) | trns[1];
      const kg = (trns[2] << 8) | trns[3];
      const kb = (trns[4] << 8) | trns[5];
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb) rgba[d + 3] = 0;
      }
    }
  } else if (colourType === 0) {
    const key = trns !== null && trns.length >= 2 ? (trns[0] << 8) | trns[1] : -1;
    for (let s = 0, d = 0; s < samples.length; s++, d += 4) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let s = 0, d = 0; s < samples.length; s += 2, d += 4) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    for (let s = 0, d = 0; s < samples.length; s++, d += 4) {
      const idx = samples[s];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- image forms

/** Whether every pixel is opaque, whether every pixel is grey, and its colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [c, count] of counts) {
      colours.push({ rgba: [(c >>> 24) & 0xff, (c >>> 16) & 0xff, (c >>> 8) & 0xff, c & 0xff], count, first: colours.length });
    }
  }
  return { opaque, grey, colours };
}

/** The one fully transparent value an image may key by tRNS instead of an alpha channel, or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** A palette form: transparent entries first (so tRNS stays short), the rest in `order`. */
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || y.count - x.count;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || lum(x) - lum(y);
  });
  const indexOf = new Map();
  entries.forEach((c, i) => indexOf.set((c.rgba[0] << 24) | (c.rgba[1] << 16) | (c.rgba[2] << 8) | c.rgba[3], i));
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = indexOf.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  const plte = new Uint8Array(entries.length * 3);
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
  });
  let trns = null;
  let lastAlpha = -1;
  entries.forEach((c, i) => {
    if (c.rgba[3] !== 255) lastAlpha = i;
  });
  if (lastAlpha >= 0) {
    trns = new Uint8Array(lastAlpha + 1);
    entries.forEach((c, i) => {
      if (i <= lastAlpha) trns[i] = c.rgba[3];
    });
  }
  return { plte, trns, indices };
}

/** The forms an image can be written in: each {colourType, bpp, samples, plte, trns, filters}. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0, 'minsum']],
      ['luminance', [0, 'minsum', 'pairs', 'brute']],
      ['first', [0, 'minsum']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters, name: 'palette-' + order });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    name: 'channels-' + ct,
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------- filtering

function filterRow(type, cur, prev, bpp, out) {
  const stride = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < stride; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev !== null ? prev[x] : 0;
    const upLeft = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let pred;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

function signedSum(row) {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;

/** An image's samples with each row behind its filter byte, by `choice` (a type, 'minsum', 'pairs' or 'brute'). */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- encoding

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS = [
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
];

function pngOfForm(width, height, form, idat) {
  const chunks = [chunk('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte !== null) chunks.push(chunk('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunk('tRNS', form.trns));
  chunks.push(chunk('IDAT', idat));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

function encode(rgba, width, height) {
  // Screen every form/filter candidate with one level-6 zlib run each; keep the best three
  // filtered streams, deflate each at level 9, then retry the winner with the remaining
  // deflate settings. A fixed candidate list — never cut by the clock — keeps runs identical.
  const top = [];
  for (const form of formsOf(rgba)) {
    const chunkBytes = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN_OPTS);
      const bytes = zlib.length + chunkBytes;
      top.push({ form, choice, data, zlib: new Uint8Array(zlib), bytes });
      top.sort((a, b) => a.bytes - b.bytes);
      if (top.length > 3) top.length = 3;
    }
  }
  let best = null;
  let bestCand = null;
  for (const cand of top) {
    for (const zlib of [cand.zlib, new Uint8Array(deflateSync(cand.data, FINAL_OPTS[0]))]) {
      const file = pngOfForm(width, height, cand.form, zlib);
      if (best === null || file.length < best.length) {
        best = file;
        bestCand = cand;
      }
    }
  }
  for (const opts of FINAL_OPTS.slice(1)) {
    const file = pngOfForm(width, height, bestCand.form, new Uint8Array(deflateSync(bestCand.data, opts)));
    if (file.length < best.length) best = file;
  }
  return best;
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const input = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  const { rgba, width, height } = decodePng(input);
  let out = encode(rgba, width, height);
  if (out === null || out.length > input.length) out = input; // never worse than the stored copy
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
