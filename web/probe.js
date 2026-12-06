// Audio Quality Checker - file header probing (browser + Node).
//
// The browser has no ffprobe, so this reads just enough of the container to know
// the codec, the *native* sample rate (decoding at any other rate would resample
// and blur the spectrum) and the declared bitrate (for fake-320 / fake-lossless
// detection). Names follow ffprobe's codec names so results match the Python tool.
//
// It also decodes plain PCM WAV / AIFF itself, which every browser can then
// handle the same way.

const td = new TextDecoder("latin1");
const str = (u8, a, n) => td.decode(u8.subarray(a, a + n));

export const AUDIO_EXTENSIONS = new Set([
  ".mp3", ".mp2", ".flac", ".wav", ".wave", ".aif", ".aiff", ".aifc", ".m4a",
  ".m4b", ".mp4", ".aac", ".alac", ".ogg", ".oga", ".opus", ".wma", ".wv",
  ".ape", ".tak", ".tta", ".dsf", ".dff", ".mka", ".webm", ".ac3", ".dts",
  ".caf", ".mpc", ".spx", ".w64", ".rf64",
]);
export const extOf = (name) => { const i = name.lastIndexOf("."); return i < 0 ? "" : name.slice(i).toLowerCase(); };

/**
 * @param {Uint8Array} u8 whole file
 * @returns {{codec, container, sampleRate, decodeRate, channels, bitsPerSample,
 *            cbrKbps, audioBytes, pcm?}}
 */
export function probe(u8) {
  const info = { codec: "unknown", container: "unknown", sampleRate: 0, decodeRate: 0, channels: 0,
    bitsPerSample: null, cbrKbps: null, audioBytes: u8.length, pcm: null };
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const tag4 = str(u8, 0, 4);
  try {
    if (tag4 === "fLaC") return probeFlac(u8, dv, info, 4, "flac");
    if (tag4 === "RIFF" || tag4 === "RF64") return probeWav(u8, dv, info);
    if (tag4 === "FORM") return probeAiff(u8, dv, info);
    if (tag4 === "OggS") return probeOgg(u8, dv, info);
    if (str(u8, 4, 4) === "ftyp") return probeMp4(u8, dv, info);
    if (tag4 === "\x1aE\xdf\xa3") { info.container = "matroska,webm"; return info; }
    if (str(u8, 0, 4) === "\x30\x26\xb2\x75") { info.container = "asf"; info.codec = "wma"; return info; }
    // ID3 then MPEG audio (or ADTS AAC, or ID3-tagged FLAC)
    let off = 0;
    if (str(u8, 0, 3) === "ID3") {
      const size = ((u8[6] & 0x7f) << 21) | ((u8[7] & 0x7f) << 14) | ((u8[8] & 0x7f) << 7) | (u8[9] & 0x7f);
      off = 10 + size + ((u8[5] & 0x10) ? 10 : 0);
      if (str(u8, off, 4) === "fLaC") return probeFlac(u8, dv, info, off + 4, "flac");
    }
    return probeMpeg(u8, dv, info, off);
  } catch (e) {
    info.error = String(e.message || e);
    return info;
  }
}

// ---- MPEG audio (MP3 / MP2) and ADTS AAC ---------------------------------
const MP3_BR = {
  // [version][layer] -> table (kbps); version: 1 = MPEG1, 2 = MPEG2/2.5
  "1-1": [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  "1-2": [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  "1-3": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  "2-1": [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  "2-2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  "2-3": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const ADTS_SR = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function parseMpegHeader(u8, i) {
  if (i + 4 > u8.length || u8[i] !== 0xff || (u8[i + 1] & 0xe0) !== 0xe0) return null;
  const verBits = (u8[i + 1] >> 3) & 3, layerBits = (u8[i + 1] >> 1) & 3;
  const brIdx = u8[i + 2] >> 4, srIdx = (u8[i + 2] >> 2) & 3, pad = (u8[i + 2] >> 1) & 1;
  if (verBits === 1 || layerBits === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const layer = 4 - layerBits, v = verBits === 3 ? 1 : 2;
  const kbps = MP3_BR[`${v}-${layer}`][brIdx];
  const sr = MP3_SR[verBits][srIdx];
  const chMode = u8[i + 3] >> 6;
  let len;
  if (layer === 1) len = (Math.floor(12 * kbps * 1000 / sr) + pad) * 4;
  else len = Math.floor((layer === 3 && v === 2 ? 72 : 144) * kbps * 1000 / sr) + pad;
  return { layer, v, kbps, sr, chMode, len };
}

function probeMpeg(u8, dv, info, start) {
  const limit = Math.min(u8.length - 4, start + 256 * 1024);
  for (let i = start; i < limit; i++) {
    if (u8[i] !== 0xff) continue;
    // ADTS AAC: 1111 1111 1111 x00x
    if ((u8[i + 1] & 0xf6) === 0xf0) {
      const srIdx = (u8[i + 2] >> 2) & 0xf;
      const flen = ((u8[i + 3] & 3) << 11) | (u8[i + 4] << 3) | (u8[i + 5] >> 5);
      if (srIdx < 13 && flen > 7 && i + flen + 1 < u8.length && u8[i + flen] === 0xff && (u8[i + flen + 1] & 0xf6) === 0xf0) {
        info.container = "aac"; info.codec = "aac";
        info.sampleRate = info.decodeRate = ADTS_SR[srIdx];
        info.channels = ((u8[i + 2] & 1) << 2) | (u8[i + 3] >> 6);
        info.audioBytes = u8.length - i;
        info.audioOffset = i;
        info.sliceable = "mpeg";
        let p = i, n = 0;                       // average frame length of the first frames
        while (n < 64 && p + 7 < u8.length && u8[p] === 0xff && (u8[p + 1] & 0xf6) === 0xf0) {
          const l = ((u8[p + 3] & 3) << 11) | (u8[p + 4] << 3) | (u8[p + 5] >> 5);
          if (l < 7) break;
          p += l; n++;
        }
        if (n) info.durationEst = (info.audioBytes / ((p - i) / n)) * 1024 / info.sampleRate;
        return info;
      }
    }
    const h = parseMpegHeader(u8, i);
    if (!h) continue;
    const h2 = parseMpegHeader(u8, i + h.len);          // confirm with the next frame
    if (!h2 || h2.sr !== h.sr || h2.layer !== h.layer) continue;
    info.container = h.layer === 3 ? "mp3" : "mp2";
    info.codec = h.layer === 3 ? "mp3" : (h.layer === 2 ? "mp2" : "mp1");
    info.sampleRate = info.decodeRate = h.sr;
    info.channels = h.chMode === 3 ? 1 : 2;
    // Xing/Info/VBRI header in the first frame => VBR (Xing) or CBR (Info)
    const sideInfo = h.v === 1 ? (h.chMode === 3 ? 17 : 32) : (h.chMode === 3 ? 9 : 17);
    const xo = i + 4 + sideInfo, x = str(u8, xo, 4);
    const isVbr = x === "Xing" || str(u8, i + 4 + 32, 4) === "VBRI";
    if (!isVbr) info.cbrKbps = h.kbps;
    let end = u8.length;
    if (end >= 128 && str(u8, end - 128, 3) === "TAG") end -= 128;
    info.audioBytes = end - i;
    info.audioOffset = i;
    info.sliceable = "mpeg";
    const spf = h.layer === 1 ? 384 : (h.layer === 3 && h.v === 2 ? 576 : 1152);
    let frames = 0;
    if ((x === "Xing" || x === "Info") && (dv.getUint32(xo + 4) & 1)) frames = dv.getUint32(xo + 8);
    else if (str(u8, i + 4 + 32, 4) === "VBRI") frames = dv.getUint32(i + 4 + 32 + 14);
    if (frames) info.durationEst = frames * spf / h.sr;
    else if (h.kbps) info.durationEst = info.audioBytes * 8 / (h.kbps * 1000);
    return info;
  }
  return info;
}

// ---- FLAC ----------------------------------------------------------------
function probeFlac(u8, dv, info, off, container) {
  info.container = container; info.codec = "flac";
  let last = false;
  while (!last && off + 4 <= u8.length) {
    const hdr = u8[off]; last = !!(hdr & 0x80);
    const type = hdr & 0x7f, len = (u8[off + 1] << 16) | (u8[off + 2] << 8) | u8[off + 3];
    if (type === 0) {
      const p = off + 4;
      info.sampleRate = info.decodeRate = (u8[p + 10] << 12) | (u8[p + 11] << 4) | (u8[p + 12] >> 4);
      info.channels = ((u8[p + 12] >> 1) & 7) + 1;
      info.bitsPerSample = (((u8[p + 12] & 1) << 4) | (u8[p + 13] >> 4)) + 1;
      const total = (u8[p + 13] & 0x0f) * 2 ** 32 + dv.getUint32(p + 14);
      if (total && info.sampleRate) info.durationEst = total / info.sampleRate;
    }
    off += 4 + len;
  }
  info.audioBytes = u8.length - off;
  info.audioOffset = off;
  if (container === "flac") info.sliceable = "flac";
  return info;
}

// ---- WAV -----------------------------------------------------------------
function probeWav(u8, dv, info) {
  if (str(u8, 8, 4) !== "WAVE") return info;
  info.container = "wav";
  let off = 12, fmt = null, dataOff = -1, dataLen = 0;
  let ds64Data = null;
  while (off + 8 <= u8.length) {
    const id = str(u8, off, 4);
    let len = dv.getUint32(off + 4, true);
    if (id === "ds64") ds64Data = dv.getUint32(off + 8 + 8, true) + dv.getUint32(off + 8 + 12, true) * 2 ** 32;
    if (id === "fmt ") {
      let tagv = dv.getUint16(off + 8, true);
      const bits = dv.getUint16(off + 22, true);
      if (tagv === 0xfffe && len >= 40) tagv = dv.getUint16(off + 8 + 24, true);
      fmt = { tag: tagv, ch: dv.getUint16(off + 10, true), sr: dv.getUint32(off + 12, true), bits,
        align: dv.getUint16(off + 20, true) };
    } else if (id === "data") {
      if (len === 0xffffffff && ds64Data !== null) len = ds64Data;
      dataOff = off + 8; dataLen = Math.min(len, u8.length - dataOff);
      break;
    }
    off += 8 + len + (len & 1);
  }
  if (!fmt) return info;
  info.sampleRate = info.decodeRate = fmt.sr;
  info.channels = fmt.ch;
  info.bitsPerSample = fmt.bits;
  info.audioBytes = dataLen;
  if (fmt.tag === 1) info.codec = fmt.bits === 8 ? "pcm_u8" : `pcm_s${fmt.bits}le`;
  else if (fmt.tag === 3) info.codec = `pcm_f${fmt.bits}le`;
  else if (fmt.tag === 0x55) info.codec = "mp3";
  else info.codec = `wav_format_0x${fmt.tag.toString(16)}`;
  if (fmt.align && fmt.sr) info.durationEst = dataLen / fmt.align / fmt.sr;
  if ((fmt.tag === 1 || fmt.tag === 3) && dataOff >= 0) {
    info.pcm = { off: dataOff, len: dataLen, bits: fmt.bits, float: fmt.tag === 3, little: true,
      unsigned8: true, ch: fmt.ch, align: fmt.align || (fmt.ch * fmt.bits / 8) };
  }
  return info;
}

// ---- AIFF / AIFC -----------------------------------------------------------
function readExtended(dv, off) {   // 80-bit IEEE 754 extended (big endian)
  const exp = dv.getUint16(off) & 0x7fff;
  const hi = dv.getUint32(off + 2), lo = dv.getUint32(off + 6);
  if (exp === 0 && hi === 0 && lo === 0) return 0;
  return (hi * 2 ** 32 + lo) * Math.pow(2, exp - 16383 - 63);
}

function probeAiff(u8, dv, info) {
  const form = str(u8, 8, 4);
  if (form !== "AIFF" && form !== "AIFC") return info;
  info.container = "aiff";
  let off = 12, comm = null, ssnd = -1, ssndLen = 0;
  while (off + 8 <= u8.length) {
    const id = str(u8, off, 4), len = dv.getUint32(off + 4);
    if (id === "COMM") {
      comm = { ch: dv.getUint16(off + 8), bits: dv.getUint16(off + 14), sr: Math.round(readExtended(dv, off + 16)),
        comp: form === "AIFC" ? str(u8, off + 26, 4) : "NONE" };
    } else if (id === "SSND") {
      const dataOffset = dv.getUint32(off + 8);
      ssnd = off + 16 + dataOffset; ssndLen = Math.min(len - 8 - dataOffset, u8.length - ssnd);
    }
    off += 8 + len + (len & 1);
  }
  if (!comm) return info;
  info.sampleRate = info.decodeRate = comm.sr;
  info.channels = comm.ch; info.bitsPerSample = comm.bits; info.audioBytes = ssndLen;
  const c = comm.comp;
  let little = false, float = false;
  if (c === "NONE" || c === "twos") info.codec = `pcm_s${comm.bits}be`;
  else if (c === "sowt") { info.codec = `pcm_s${comm.bits}le`; little = true; }
  else if (c === "fl32" || c === "FL32") { info.codec = "pcm_f32be"; float = true; info.bitsPerSample = 32; }
  else if (c === "fl64" || c === "FL64") { info.codec = "pcm_f64be"; float = true; info.bitsPerSample = 64; }
  else { info.codec = `aifc_${c.trim()}`; return info; }
  if (comm.sr && comm.ch) info.durationEst = ssndLen / (comm.ch * Math.ceil(info.bitsPerSample / 8)) / comm.sr;
  if (ssnd >= 0) {
    const bits = info.bitsPerSample;
    info.pcm = { off: ssnd, len: ssndLen, bits, float, little, unsigned8: false, ch: comm.ch,
      align: comm.ch * Math.ceil(bits / 8) };
  }
  return info;
}

/** Decode the PCM described by probe().pcm into Float32Array channels. */
export function decodePCM(u8, pcm) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const bps = Math.ceil(pcm.bits / 8), ch = pcm.ch, align = pcm.align || ch * bps;
  const n = Math.floor(pcm.len / align);
  const out = Array.from({ length: ch }, () => new Float32Array(n));
  const le = pcm.little;
  for (let i = 0; i < n; i++) {
    let p = pcm.off + i * align;
    for (let c = 0; c < ch; c++, p += bps) {
      let v;
      if (pcm.float) v = bps === 8 ? dv.getFloat64(p, le) : dv.getFloat32(p, le);
      else if (bps === 1) v = pcm.unsigned8 ? (u8[p] - 128) / 128 : dv.getInt8(p) / 128;
      else if (bps === 2) v = dv.getInt16(p, le) / 32768;
      else if (bps === 3) {
        const b0 = u8[p], b1 = u8[p + 1], b2 = u8[p + 2];
        let x = le ? (b0 | (b1 << 8) | (b2 << 16)) : ((b0 << 16) | (b1 << 8) | b2);
        if (x & 0x800000) x -= 0x1000000;
        v = x / 8388608;
      } else v = dv.getInt32(p, le) / 2147483648;
      out[c][i] = v;
    }
  }
  return out;
}

// ---- Ogg (Vorbis / Opus / FLAC) --------------------------------------------
function probeOgg(u8, dv, info) {
  info.container = "ogg";
  const segs = u8[26], body = 27 + segs;
  if (str(u8, body, 8) === "OpusHead") {
    info.codec = "opus"; info.channels = u8[body + 9];
    info.sampleRate = 48000; info.decodeRate = 48000;     // Opus always decodes at 48 kHz
  } else if (str(u8, body, 7) === "\x01vorbis") {
    info.codec = "vorbis"; info.channels = u8[body + 11];
    info.sampleRate = info.decodeRate = dv.getUint32(body + 12, true);
    const nominal = dv.getInt32(body + 20, true);
    if (nominal > 0) info.nominalKbps = nominal / 1000;
  } else if (str(u8, body, 5) === "\x7fFLAC") {
    probeFlac(u8, dv, info, body + 13, "ogg");
    info.audioBytes = u8.length;
  }
  // header pages have granule 0; audio starts at the first page with a granule > 0
  let off = 0, firstAudio = -1;
  while (off + 27 <= u8.length && str(u8, off, 4) === "OggS") {
    const gLo = dv.getUint32(off + 6, true), gHi = dv.getUint32(off + 10, true);
    let len = 27 + u8[off + 26];
    for (let k = 0; k < u8[off + 26]; k++) len += u8[off + 27 + k];
    if ((gLo || gHi) && gHi !== 0xffffffff) { firstAudio = off; break; }
    off += len;
  }
  for (let p = u8.length - 27; p >= Math.max(0, u8.length - 131072); p--) {
    if (u8[p] === 0x4f && str(u8, p, 4) === "OggS") {
      const g = dv.getUint32(p + 6, true) + dv.getUint32(p + 10, true) * 2 ** 32;
      const preSkip = info.codec === "opus" ? dv.getUint16(body + 10, true) : 0;
      const rate = info.codec === "opus" ? 48000 : info.sampleRate;
      if (rate) info.durationEst = Math.max(0, g - preSkip) / rate;
      break;
    }
  }
  if (firstAudio > 0) { info.audioOffset = firstAudio; info.sliceable = "ogg"; }
  return info;
}

// ---- MP4 / M4A -------------------------------------------------------------
const CONTAINER_ATOMS = new Set(["moov", "trak", "mdia", "minf", "stbl", "udta", "edts", "dinf"]);

function probeMp4(u8, dv, info) {
  info.container = "mov,mp4,m4a,3gp,3g2,mj2";
  let mdatBytes = 0, found = null;
  const walk = (start, end, depth) => {
    let off = start;
    while (off + 8 <= end && depth < 10) {
      let size = dv.getUint32(off);
      const type = str(u8, off + 4, 4);
      let hdr = 8;
      if (size === 1) { size = dv.getUint32(off + 8) * 2 ** 32 + dv.getUint32(off + 12); hdr = 16; }
      else if (size === 0) size = end - off;
      if (size < hdr) break;
      if (type === "mdat") mdatBytes += Math.min(size, end - off) - hdr;
      else if (type === "mvhd") {
        const v = u8[off + hdr];
        const ts = dv.getUint32(off + hdr + (v === 1 ? 20 : 12));
        const du = v === 1 ? dv.getUint32(off + hdr + 24) * 2 ** 32 + dv.getUint32(off + hdr + 28) : dv.getUint32(off + hdr + 16);
        if (ts) info.durationEst = du / ts;
      }
      else if (CONTAINER_ATOMS.has(type)) walk(off + hdr, Math.min(off + size, end), depth + 1);
      else if (type === "stsd" && !found) {
        const e = off + hdr + 8;                   // version/flags + entry count
        const fmt = str(u8, e + 4, 4);
        if (["mp4a", "alac", "Opus", "fLaC", "ac-3", "ec-3", ".mp3", "lpcm", "sowt", "twos"].includes(fmt)) {
          const s = e + 8;                          // after size+type
          found = { fmt, ch: dv.getUint16(s + 16), bits: dv.getUint16(s + 18), sr: dv.getUint32(s + 24) >>> 16 };
          if (fmt === "mp4a") {                     // esds -> avgBitrate, audio object type
            const esds = indexOf(u8, "esds", s + 28, Math.min(off + size, end));
            if (esds > 0) {
              const dcd = findTag(u8, esds + 8, Math.min(off + size, end), 0x04);
              if (dcd > 0) {
                found.objType = u8[dcd];
                found.avgBitrate = dv.getUint32(dcd + 9);
              }
            }
          }
          if (fmt === "alac") {                     // real rate is in the 'alac' magic cookie
            const ck = indexOf(u8, "alac", s + 28, Math.min(off + size, end));
            if (ck > 0) found.sr = dv.getUint32(ck + 4 + 4 + 20);
          }
        }
      }
      off += size;
    }
  };
  walk(0, u8.length, 0);
  if (found) {
    info.codec = { mp4a: "aac", alac: "alac", Opus: "opus", fLaC: "flac", "ac-3": "ac3",
      "ec-3": "eac3", ".mp3": "mp3" }[found.fmt] || `pcm_${found.fmt}`;
    if (found.objType === 0x6b || found.objType === 0x69) info.codec = "mp3";
    info.channels = found.ch;
    info.sampleRate = info.decodeRate = found.sr;
    if (info.codec === "alac") info.bitsPerSample = found.bits;
    if (found.avgBitrate) info.nominalKbps = found.avgBitrate / 1000;
  }
  if (mdatBytes) info.audioBytes = mdatBytes;
  return info;
}

function indexOf(u8, s, a, b) {
  const c0 = s.charCodeAt(0);
  for (let i = a; i < b - 4; i++) {
    if (u8[i] === c0 && str(u8, i, 4) === s) return i;
  }
  return -1;
}
// MPEG-4 descriptor search: returns offset of the payload of the first tag `tag`
function findTag(u8, a, b, tag) {
  for (let i = a; i < b - 2; i++) {
    if (u8[i] !== tag) continue;
    let p = i + 1, len = 0, k = 0;
    do { len = (len << 7) | (u8[p] & 0x7f); } while ((u8[p++] & 0x80) && ++k < 4);
    if (len >= 13 && len < 64) return p;
  }
  return -1;
}

/** Declared bitrate (kbps) once the duration is known. */
export function declaredKbps(info, fileSize, duration) {
  if (info.cbrKbps) return info.cbrKbps;
  if (info.codec && info.codec.startsWith("pcm_") && info.bitsPerSample) {
    return info.sampleRate * info.bitsPerSample * info.channels / 1000;
  }
  if (info.nominalKbps && info.codec !== "vorbis") return info.nominalKbps;
  if (!duration) return null;
  const bytes = ["flac", "alac"].includes(info.codec) ? fileSize : info.audioBytes;
  return bytes * 8 / duration / 1000;
}

// ---- sampling long files -------------------------------------------------
/**
 * Pick `count` segments of `segSec` seconds spread evenly over a track of `dur` seconds.
 * Returns [[startSec, lenSec], ...] or null when the track is short enough to take whole.
 */
export function planSegments(dur, count, segSec) {
  if (!dur || dur <= count * segSec * 1.1) return null;
  const out = [];
  const usable = dur - segSec;
  for (let k = 0; k < count; k++) out.push([usable * (k + 0.5) / count, segSec]);
  return out;
}

function nextOggPage(u8, p) {
  for (let i = p; i + 4 <= u8.length; i++) if (u8[i] === 0x4f && str(u8, i, 4) === "OggS") return i;
  return u8.length;
}
const CRC8 = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
    t[i] = c;
  }
  return t;
})();
/** Next real FLAC frame: sync code plus a frame header whose CRC-8 checks out. */
function nextFlacFrame(u8, p) {
  for (let i = p; i + 16 <= u8.length; i++) {
    if (u8[i] !== 0xff || (u8[i + 1] & 0xfe) !== 0xf8) continue;
    const bs = u8[i + 2] >> 4, sr = u8[i + 2] & 0xf, chan = u8[i + 3] >> 4, ss = (u8[i + 3] >> 1) & 7;
    if (bs === 0 || sr === 15 || chan > 10 || ss === 3 || ss === 7 || (u8[i + 3] & 1)) continue;
    let q = i + 4;                                   // UTF-8 coded frame/sample number
    const b0 = u8[q];
    let extra = b0 < 0x80 ? 0 : b0 >= 0xfe ? 6 : b0 >= 0xfc ? 5 : b0 >= 0xf8 ? 4 : b0 >= 0xf0 ? 3 : b0 >= 0xe0 ? 2 : b0 >= 0xc0 ? 1 : -1;
    if (extra < 0) continue;
    q += 1 + extra;
    if (bs === 6) q += 1; else if (bs === 7) q += 2;
    if (sr === 12) q += 1; else if (sr === 13 || sr === 14) q += 2;
    let crc = 0;
    for (let k = i; k < q; k++) crc = CRC8[crc ^ u8[k]];
    if (crc === u8[q]) return i;
  }
  return u8.length;
}
/** Next MPEG audio / ADTS frame that is followed by another valid frame. */
function nextMpegFrame(u8, p) {
  for (let i = p; i + 8 <= u8.length; i++) {
    if (u8[i] !== 0xff) continue;
    if ((u8[i + 1] & 0xf6) === 0xf0) {             // ADTS
      const l = ((u8[i + 3] & 3) << 11) | (u8[i + 4] << 3) | (u8[i + 5] >> 5);
      if (l > 7 && i + l + 1 < u8.length && u8[i + l] === 0xff && (u8[i + l + 1] & 0xf6) === 0xf0) return i;
      continue;
    }
    const h = parseMpegHeader(u8, i);
    if (!h) continue;
    const h2 = parseMpegHeader(u8, i + h.len);
    if (h2 && h2.sr === h.sr && h2.layer === h.layer) return i;
  }
  return u8.length;
}

/**
 * Build a smaller, still decodable file from segments of a long one, so the browser
 * never has to decode an hour of audio. MPEG audio and ADTS resync on any byte,
 * FLAC and Ogg are cut on frame / page boundaries behind their headers.
 * Returns a Uint8Array, or null if this format can't be cut (MP4, WebM, ...).
 */
export function sampleFile(u8, info, segments) {
  if (!info.sliceable || !info.durationEst || !segments) return null;
  const a0 = info.audioOffset, bytes = info.audioBytes, perSec = bytes / info.durationEst;
  const parts = [];
  if (info.sliceable !== "mpeg") parts.push(u8.subarray(0, a0));       // headers
  for (const [start, len] of segments) {
    let p0 = Math.floor(a0 + start * perSec), p1 = Math.min(a0 + bytes, Math.floor(a0 + (start + len) * perSec));
    if (info.sliceable === "ogg") { p0 = nextOggPage(u8, p0); p1 = nextOggPage(u8, p1); }
    if (info.sliceable === "flac") { p0 = nextFlacFrame(u8, p0); p1 = nextFlacFrame(u8, p1); }
    if (info.sliceable === "mpeg") { p0 = nextMpegFrame(u8, p0); p1 = nextMpegFrame(u8, p1); }
    if (p1 > p0) parts.push(u8.subarray(p0, p1));
  }
  const total = parts.reduce((n, x) => n + x.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const x of parts) { out.set(x, o); o += x.length; }
  return out;
}

/** Decode only some time ranges of a PCM file (WAV/AIFF). */
export function decodePCMSegments(u8, pcm, sampleRate, segments) {
  const align = pcm.align || pcm.ch * Math.ceil(pcm.bits / 8);
  const total = Math.floor(pcm.len / align);
  const pieces = segments.map(([start, len]) => {
    const f0 = Math.min(total, Math.floor(start * sampleRate)), f1 = Math.min(total, Math.floor((start + len) * sampleRate));
    return decodePCM(u8, { ...pcm, off: pcm.off + f0 * align, len: (f1 - f0) * align });
  });
  return pieces[0].map((_, c) => {
    const n = pieces.reduce((k, p) => k + p[c].length, 0), out = new Float32Array(n);
    let o = 0;
    for (const p of pieces) { out.set(p[c], o); o += p[c].length; }
    return out;
  });
}
