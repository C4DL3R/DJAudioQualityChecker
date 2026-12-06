// Audio Quality Checker - ALAC (Apple Lossless) decoder for M4A/MP4 files.
// Firefox and Chrome can't decode ALAC with decodeAudioData, so the page does it here.
// Follows Apple's open-source reference decoder (ALACDecoder, ag_dec, dp_dec, matrix_dec):
// adaptive Golomb-Rice entropy coding, an adaptive FIR predictor and stereo unmixing.
// The output is bit-identical to FFmpeg's decoder (checked in web/test.mjs).

const td = new TextDecoder("latin1");
const str = (u8, a, n) => td.decode(u8.subarray(a, a + n));

const ID_SCE = 0, ID_CPE = 1, ID_CCE = 2, ID_LFE = 3, ID_DSE = 4, ID_PCE = 5, ID_FIL = 6, ID_END = 7;
const QBSHIFT = 9, QB = 1 << QBSHIFT, MMULSHIFT = 2, MDENSHIFT = QBSHIFT - MMULSHIFT - 1;
const MOFF = 1 << (MDENSHIFT - 2), BITOFF = 24, MAX_PREFIX_16 = 9, MAX_PREFIX_32 = 9;
const MAX_DATATYPE_BITS_16 = 16, N_MAX_MEAN_CLAMP = 0xffff, N_MEAN_CLAMP_VAL = 0xffff;

// ALAC stores multichannel audio as C, L, R, ...; this is where each coded channel goes in
// the usual order (L, R, C, LFE, ...), like FFmpeg's decoder. Only L and R are kept.
const CHANNEL_ORDER = [[0], [0, 1], [2, 0, 1], [2, 0, 1, 3], [2, 0, 1, 3, 4], [2, 0, 1, 4, 5, 3],
  [2, 0, 1, 4, 5, 6, 3], [2, 6, 7, 0, 1, 4, 5, 3]];

// ---- MP4 container ---------------------------------------------------------
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl"]);

function boxes(u8, dv, start, end, cb) {
  let off = start;
  while (off + 8 <= end) {
    let size = dv.getUint32(off), hdr = 8;
    const type = str(u8, off + 4, 4);
    if (size === 1) { size = dv.getUint32(off + 8) * 2 ** 32 + dv.getUint32(off + 12); hdr = 16; }
    else if (size === 0) size = end - off;
    if (size < hdr) break;
    cb(type, off + hdr, Math.min(off + size, end));
    off += size;
  }
}

/**
 * Find the ALAC track of an M4A file: its decoder config (the "magic cookie") and where
 * each packet lives. Returns null if the file has no ALAC track.
 */
export function parseAlac(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let track = null;
  const walk = (start, end, t) => boxes(u8, dv, start, end, (type, a, b) => {
    if (type === "trak") {
      const tt = {};
      walk(a, b, tt);
      if (!track && tt.cookie && tt.sizes && tt.chunks && tt.stsc) track = tt;
    } else if (CONTAINERS.has(type)) walk(a, b, t);
    else if (!t) return;
    else if (type === "stsd") {
      const e = a + 8;                                   // version/flags, entry count
      if (str(u8, e + 4, 4) !== "alac") return;
      // sample entry: 8 header + 28 audio fields, then the 'alac' box with the cookie
      boxes(u8, dv, e + 36, Math.min(e + dv.getUint32(e), b), (t2, a2) => {
        if (t2 === "alac" && a2 + 4 + 24 <= b) t.cookie = a2 + 4;    // skip version/flags
      });
    } else if (type === "stsz") {
      const fixed = dv.getUint32(a + 4), n = dv.getUint32(a + 8);
      const sizes = new Uint32Array(n);
      for (let i = 0; i < n; i++) sizes[i] = fixed || dv.getUint32(a + 12 + 4 * i);
      t.sizes = sizes;
    } else if (type === "stco" || type === "co64") {
      const n = dv.getUint32(a + 4), c = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        c[i] = type === "stco" ? dv.getUint32(a + 8 + 4 * i)
          : dv.getUint32(a + 8 + 8 * i) * 2 ** 32 + dv.getUint32(a + 12 + 8 * i);
      }
      t.chunks = c;
    } else if (type === "stsc") {
      const n = dv.getUint32(a + 4), e = [];
      for (let i = 0; i < n; i++) e.push([dv.getUint32(a + 8 + 12 * i), dv.getUint32(a + 12 + 12 * i)]);
      t.stsc = e;
    }
  });
  walk(0, u8.length, null);
  if (!track) return null;

  const c = track.cookie;
  const cfg = {
    frameLength: dv.getUint32(c), bitDepth: u8[c + 5], pb: u8[c + 6], mb: u8[c + 7], kb: u8[c + 8],
    channels: u8[c + 9], maxRun: dv.getUint16(c + 10), sampleRate: dv.getUint32(c + 20),
  };
  if (![16, 20, 24, 32].includes(cfg.bitDepth) || !cfg.channels || !cfg.frameLength) {
    throw new Error(`unsupported ALAC stream (${cfg.bitDepth}-bit, ${cfg.channels} ch)`);
  }
  // packet offsets from the chunk table: stsc runs of samples-per-chunk
  const { sizes, chunks, stsc } = track;
  const offsets = new Float64Array(sizes.length);
  let s = 0;
  for (let r = 0; r < stsc.length && s < sizes.length; r++) {
    const first = stsc[r][0] - 1, last = r + 1 < stsc.length ? stsc[r + 1][0] - 1 : chunks.length;
    for (let ch = first; ch < last && s < sizes.length; ch++) {
      let p = chunks[ch];
      for (let k = 0; k < stsc[r][1] && s < sizes.length; k++) { offsets[s] = p; p += sizes[s]; s++; }
    }
  }
  return { ...cfg, offsets, sizes, packets: s };
}

// ---- bit reading ------------------------------------------------------------
class Bits {
  constructor(u8, start, end) { this.u8 = u8; this.end = end; this.pos = start * 8; }
  byte(i) { return i < this.end ? this.u8[i] : 0; }
  /** 32 bits starting at bit position p (zeros past the end) */
  peek32(p) {
    const i = p >>> 3, sh = p & 7;
    const w = ((this.byte(i) << 24) | (this.byte(i + 1) << 16) | (this.byte(i + 2) << 8) | this.byte(i + 3)) >>> 0;
    return sh ? ((w << sh) | (this.byte(i + 4) >>> (8 - sh))) >>> 0 : w;
  }
  read(n) {                                  // n = 1..32, unsigned
    const v = n === 32 ? this.peek32(this.pos) : this.peek32(this.pos) >>> (32 - n);
    this.pos += n;
    return v;
  }
  align() { this.pos = (this.pos + 7) & ~7; }
}

const clz = Math.clz32;
const signOf = (i) => (i > 0 ? 1 : i < 0 ? -1 : 0);

// ---- adaptive Golomb decoding (ag_dec) --------------------------------------
function dynGet(bits, m, k) {               // used for runs of zeros
  let p = bits.pos, s = bits.peek32(p);
  let pre = clz(~s >>> 0);
  let result;
  if (pre >= MAX_PREFIX_16) {
    p += MAX_PREFIX_16;
    result = (s << MAX_PREFIX_16) >>> (32 - MAX_DATATYPE_BITS_16);
    p += MAX_DATATYPE_BITS_16;
  } else {
    p += pre + 1;
    s = (s << (pre + 1)) >>> 0;
    const v = s >>> (32 - k);
    p += k;
    result = pre * m + v - 1;
    if (v < 2) { result -= v - 1; p -= 1; }
  }
  bits.pos = p;
  return result;
}

function dynGet32(bits, m, k, maxBits) {
  let p = bits.pos, s = bits.peek32(p);
  let pre = clz(~s >>> 0);
  let result;
  if (pre >= MAX_PREFIX_32) {
    p += MAX_PREFIX_32;
    const w = bits.peek32(p);
    result = maxBits === 32 ? w : w >>> (32 - maxBits);
    p += maxBits;
  } else {
    p += pre + 1;
    s = (s << (pre + 1)) >>> 0;
    const v = s >>> (32 - k);
    p += k;
    result = pre * m + v - 1;
    if (v < 2) { result -= v - 1; p -= 1; }
  }
  bits.pos = p;
  return result;
}

function dynDecomp(bits, out, numSamples, maxSize, mb0, pb, kb, maxRun) {
  const wb = (1 << kb) - 1;
  let mb = mb0, zmode = 0, c = 0;
  while (c < numSamples) {
    let m = mb >>> QBSHIFT;
    let k = 31 - clz(m + 3);
    if (k > kb) k = kb;
    m = (1 << k) - 1;
    const n = dynGet32(bits, m, k, maxSize);
    const nd = n + zmode;                    // the lowest bit is the sign
    out[c++] = nd & 1 ? -((nd + 1) >>> 1) : (nd + 1) >>> 1;
    mb = (Math.imul(pb, nd) + mb - ((Math.imul(pb, mb) >>> 0) >>> QBSHIFT)) >>> 0;
    if (n > N_MAX_MEAN_CLAMP) mb = N_MEAN_CLAMP_VAL;
    zmode = 0;
    if (((mb << MMULSHIFT) >>> 0) < QB && c < numSamples) {
      zmode = 1;
      const kz = clz(mb) - BITOFF + ((mb + MOFF) >>> MDENSHIFT);
      const mz = ((1 << kz) - 1) & wb;
      const run = dynGet(bits, mz, kz);
      if (c + run > numSamples) throw new Error("ALAC: bad zero run");
      for (let j = 0; j < run; j++) out[c++] = 0;
      if (run >= 65535) zmode = 0;
      mb = 0;
    }
  }
  void maxRun;
}

// ---- adaptive predictor (dp_dec) --------------------------------------------
function unpcBlock(pc1, out, num, coefs, numActive, chanBits, denShift) {
  const chanShift = 32 - chanBits;
  const denHalf = denShift ? 1 << (denShift - 1) : 0;
  out[0] = pc1[0];
  if (numActive === 0) {
    if (pc1 !== out) out.set(pc1.subarray(1, num), 1);
    return;
  }
  if (numActive === 31) {
    let prev = out[0];
    for (let j = 1; j < num; j++) {
      prev = ((pc1[j] + prev) << chanShift) >> chanShift;
      out[j] = prev;
    }
    return;
  }
  for (let j = 1; j <= numActive && j < num; j++) out[j] = ((pc1[j] + out[j - 1]) << chanShift) >> chanShift;
  const lim = numActive + 1;
  for (let j = lim; j < num; j++) {
    const top = out[j - lim], base = j - 1;
    let sum1 = 0;
    for (let k = 0; k < numActive; k++) sum1 = (sum1 + Math.imul(coefs[k], out[base - k] - top)) | 0;
    let del = pc1[j], del0 = del;
    const sg = signOf(del);
    del = (del + top + ((sum1 + denHalf) >> denShift)) | 0;
    out[j] = (del << chanShift) >> chanShift;
    if (sg > 0) {
      for (let k = numActive - 1; k >= 0; k--) {
        const dd = top - out[base - k], sgn = signOf(dd);
        coefs[k] -= sgn;
        del0 = (del0 - Math.imul(numActive - k, Math.imul(sgn, dd) >> denShift)) | 0;
        if (del0 <= 0) break;
      }
    } else if (sg < 0) {
      for (let k = numActive - 1; k >= 0; k--) {
        const dd = top - out[base - k], sgn = signOf(dd);
        coefs[k] += sgn;
        del0 = (del0 - Math.imul(numActive - k, Math.imul(-sgn, dd) >> denShift)) | 0;
        if (del0 >= 0) break;
      }
    }
  }
}

// ---- frames -----------------------------------------------------------------
function makeState(cfg) {
  const n = cfg.frameLength;
  return { pred: new Int32Array(n), u: new Int32Array(n), v: new Int32Array(n),
    shift: new Uint32Array(n * 2), coefsU: new Int16Array(32), coefsV: new Int16Array(32) };
}

function readSubframeHeader(b, coefs) {
  let h = b.read(8);
  const mode = h >>> 4, denShift = h & 15;
  h = b.read(8);
  const pbFactor = h >>> 5, num = h & 31;
  for (let i = 0; i < num; i++) coefs[i] = b.read(16);       // Int16Array stores it signed
  return { mode, denShift, pbFactor, num };
}

function decompress(b, st, sub, coefs, out, n, chanBits, cfg) {
  dynDecomp(b, st.pred, n, chanBits, cfg.mb, (cfg.pb * sub.pbFactor) >> 2, cfg.kb, cfg.maxRun);
  if (sub.mode === 0) unpcBlock(st.pred, out, n, coefs, sub.num, chanBits, sub.denShift);
  else {
    unpcBlock(st.pred, st.pred, n, null, 31, chanBits, 0);
    unpcBlock(st.pred, out, n, coefs, sub.num, chanBits, sub.denShift);
  }
}

function readVerbatim(b, out, n, chanBits, stride, at) {
  const shift = 32 - chanBits;
  if (chanBits <= 16) {
    for (let i = 0; i < n; i++) out[at + i * stride] = (b.read(chanBits) << shift) >> shift;
  } else {
    const extra = chanBits - 16;
    for (let i = 0; i < n; i++) out[at + i * stride] = ((b.read(16) << 16) >> shift) | b.read(extra);
  }
}

/** Decode one packet, appending to the float channel arrays at offset `at`. Returns the sample count. */
function decodePacket(b, cfg, st, outs, at, scale) {
  let ch = 0, frameSamples = 0;
  for (;;) {
    const tag = b.read(3);
    if (tag === ID_END) { b.align(); break; }
    if (tag === ID_SCE || tag === ID_LFE || tag === ID_CPE) {
      const pair = tag === ID_CPE;
      b.read(4); b.read(12);                                  // element instance, unused
      const hb = b.read(4);
      const partial = hb >>> 3, bytesShifted = (hb >>> 1) & 3, escape = hb & 1;
      let n = cfg.frameLength;
      if (partial) n = b.read(32);
      if (n > cfg.frameLength) throw new Error("ALAC: frame too long");
      const shiftBits = bytesShifted * 8;
      let chanBits = cfg.bitDepth - shiftBits + (pair ? 1 : 0);
      let mixBits = 0, mixRes = 0, shiftPos = -1;
      if (!escape) {
        mixBits = b.read(8);
        mixRes = (b.read(8) << 24) >> 24;
        const subU = readSubframeHeader(b, st.coefsU);
        const subV = pair ? readSubframeHeader(b, st.coefsV) : null;
        if (bytesShifted) { shiftPos = b.pos; b.pos += shiftBits * n * (pair ? 2 : 1); }
        decompress(b, st, subU, st.coefsU, st.u, n, chanBits, cfg);
        if (pair) decompress(b, st, subV, st.coefsV, st.v, n, chanBits, cfg);
      } else {
        chanBits = cfg.bitDepth;
        if (pair) {
          for (let i = 0; i < n; i++) {
            readVerbatim(b, st.u, 1, chanBits, 1, i);
            readVerbatim(b, st.v, 1, chanBits, 1, i);
          }
        } else readVerbatim(b, st.u, n, chanBits, 1, 0);
      }
      if (shiftPos >= 0) {
        const end = b.pos;
        b.pos = shiftPos;
        for (let i = 0; i < n * (pair ? 2 : 1); i++) st.shift[i] = b.read(shiftBits);
        b.pos = end;
      }
      const sh = escape ? 0 : shiftBits;
      if (!pair) {
        const o = outs[ch];
        if (o) {
          for (let i = 0; i < n; i++) o[at + i] = (sh ? ((st.u[i] << sh) | st.shift[i]) : st.u[i]) * scale;
        }
      } else {
        const L = outs[ch], R = outs[ch + 1];
        for (let i = 0; i < n; i++) {
          let l = st.u[i], r = st.v[i];
          if (mixRes) { l = (st.u[i] + st.v[i] - (Math.imul(mixRes, st.v[i]) >> mixBits)) | 0; r = l - st.v[i]; }
          if (sh) { l = (l << sh) | st.shift[2 * i]; r = (r << sh) | st.shift[2 * i + 1]; }
          if (L) L[at + i] = l * scale;
          if (R) R[at + i] = r * scale;
        }
      }
      ch += pair ? 2 : 1;
      frameSamples = n;
    } else if (tag === ID_DSE) {
      b.read(4);
      const aligned = b.read(1);
      let count = b.read(8);
      if (count === 255) count += b.read(8);
      if (aligned) b.align();
      b.pos += count * 8;
    } else if (tag === ID_FIL) {
      let count = b.read(4);
      if (count === 15) count += b.read(8) - 1;
      b.pos += count * 8;
    } else {
      throw new Error(`ALAC: unsupported element ${tag === ID_CCE ? "CCE" : tag === ID_PCE ? "PCE" : tag}`);
    }
    if (ch >= cfg.channels) break;            // all channels read (like Apple's decoder)
  }
  return frameSamples;
}

/**
 * Decode an ALAC track (from parseAlac) to float channels.
 * segments: optional [[startSec, lenSec], ...]: only those parts are decoded and joined.
 */
export function decodeAlac(u8, cfg, segments = null) {
  const fl = cfg.frameLength;
  let ranges = [[0, cfg.packets]];
  if (segments) {
    ranges = segments.map(([start, len]) => {
      const p0 = Math.min(cfg.packets, Math.floor(start * cfg.sampleRate / fl));
      return [p0, Math.min(cfg.packets, Math.max(p0 + 1, Math.ceil((start + len) * cfg.sampleRate / fl)))];
    });
  }
  const capacity = ranges.reduce((n, [a, b]) => n + (b - a) * fl, 0);
  const nOut = Math.min(cfg.channels, 2);
  const kept = Array.from({ length: nOut }, () => new Float32Array(capacity));
  const order = CHANNEL_ORDER[cfg.channels - 1] || CHANNEL_ORDER[1];
  const outs = Array.from({ length: cfg.channels }, (_, c) => kept[order[c] ?? c] || null);   // by coded channel
  const st = makeState(cfg);
  const scale = 1 / 2 ** (cfg.bitDepth - 1);
  let at = 0;
  for (const [p0, p1] of ranges) {
    for (let p = p0; p < p1; p++) {
      const off = cfg.offsets[p], size = cfg.sizes[p];
      if (off + size > u8.length) throw new Error("ALAC: file is truncated");
      at += decodePacket(new Bits(u8, off, off + size), cfg, st, outs, at, scale);
    }
  }
  return kept.map((o) => o.subarray(0, at));
}
