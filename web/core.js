// Audio Quality Checker - analysis core (browser + Node).
//
// A line-by-line port of audio_quality_checker.py. Keep the two in step: after any
// change run  `node web/test.mjs <folder with audio>`  which compares both.
//
// Input: decoded PCM (one Float32Array per channel) at the file's native sample
// rate, plus metadata from probe.js. Output: the same result fields as the
// Python Result dataclass (snake_case, so CSV files from both match).
import { trackFeatures } from "./features.js?v=1.2.1";

export const VERSION = "1.2.1";

// ---- analysis parameters (same names/values as the Python constants) ----
export const FFT_SIZE = 8192;
export const HOP = FFT_SIZE / 2;
export const BLOCK_SECONDS = 5.0;
export const SPECTRO_COLUMN_SECONDS = 0.5;
export const SPECTRO_BIN_GROUP = 4;
export const MAX_SLICES = 8;
export const SILENCE_RMS = Math.pow(10, -70 / 20);
export const DB_FLOOR = -160.0;
export const BAND_HZ = 100.0;
export const SEARCH_START_HZ = 5000.0;
export const REF_BAND = [2000.0, 8000.0];
export const CLIFF_SIDE_BANDS = 4;
export const CLIFF_MIN_DROP_DB = 18.0;
export const SILENCE_DEPTH_DB = 60.0;
export const FLAT_FLOOR_SPREAD_DB = 3.0;
export const FLAT_FLOOR_DEPTH_DB = 35.0;
export const CONTENT_DB_BELOW_REF = 45.0;
export const SLICE_AGREE_HZ = 400.0;
export const DEAD_CORR_MAX = 0.3;
export const CORR_CONTRAST_MIN = 0.4;
export const QUIET_PRECLIFF_DB = -50.0;
export const DEFAULT_MIN_CUTOFF_HZ = 20000.0;
export const BORDERLINE_CUTOFF_HZ = 19000.0;

export const PASS = "PASS", BORDERLINE = "BORDERLINE", FAIL = "FAIL",
  INCONCLUSIVE = "INCONCLUSIVE", ERROR = "ERROR";

export const LOSSLESS_CODECS = new Set([
  "flac", "alac", "wavpack", "ape", "tak", "tta", "mlp", "truehd", "shorten",
  "mp4als", "dsd_lsbf", "dsd_msbf", "dsd_lsbf_planar", "dsd_msbf_planar",
]);
export const isLosslessCodec = (c) => LOSSLESS_CODECS.has(c) || String(c).startsWith("pcm_");

export const MP3_EQUIVALENCE = [
  [64, 10500], [80, 13000], [96, 15000], [112, 15400], [128, 16400],
  [160, 17200], [192, 18500], [256, 19300], [320, 20000],
];

export const LOSSLESS_CHECK_LABELS = {
  "genuine": "genuine lossless",
  "lossy-source": "FAKE lossless (lossy source)",
  "likely-lossy-source": "probably not lossless (320-class lossy source?)",
  "upsampled": "upsampled (not true hi-res)",
  "padded-bit-depth": "padded bit depth",
  "unclear": "can't tell (limited bandwidth)",
};

export const QUALITY_LABELS = {
  "lossless": "Genuine lossless / full bandwidth",
  "lossless-upsampled": "Lossless, upsampled (not true hi-res)",
  "high-320": "High quality (320 kbps class)",
  "high-256": "High-ish (224-256 kbps / V0 class)",
  "medium": "Medium (160-192 kbps class)",
  "low": "Low (~128 kbps class)",
  "very-low": "Very low (below 128 kbps class)",
  "limited-bandwidth": "Limited bandwidth (no encoder signature)",
  "low-sample-rate": "Sample rate too low",
  "silent": "Silent / too quiet to analyse",
};

export const CSV_FIELDS = ["path", "verdict", "classification", "quality_label", "estimated_bitrate",
  "equivalent_mp3_kbps", "cutoff_hz", "confidence", "is_fake", "encoder_signature",
  "summary", "notes", "codec", "container", "sample_rate", "channels",
  "bits_per_sample", "declared_bitrate_kbps", "duration_s", "analysed_s",
  "slice_cutoffs_hz", "cliff_drop_db", "floor_depth_db", "high_freq_energy", "detection",
  "slices_agreeing", "slices_total", "pre_cliff_db", "corr_above", "lossless_check", "effective_bits",
  "bpm", "bpm_confidence", "key", "camelot", "key_confidence", "energy", "mood",
  "loudness_lufs", "true_peak_dbtp", "plr_db", "stereo_width_pct", "phase_correlation",
  "out_of_phase_pct", "bass_pct", "mid_pct", "treble_pct",
  "error", "checked_at"];

// ---- small numeric helpers matching numpy / Python semantics ------------
/** Python's round(): halves go to the even neighbour. */
export function pyRound(x, nd = 0) {
  const m = Math.pow(10, nd), v = x * m, f = Math.floor(v), d = v - f;
  let r;
  if (Math.abs(d - 0.5) < 1e-9) r = (f % 2 === 0) ? f : f + 1;
  else r = Math.round(v);
  return r / m;
}
function median(xs) {
  if (!xs.length) return 0.0;
  const s = Float64Array.from(xs).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function nanMedian(xs) {
  const v = xs.filter((x) => !Number.isNaN(x));
  return v.length ? median(v) : NaN;
}
function mean(arr, a = 0, b = arr.length) {
  let s = 0;
  for (let i = a; i < b; i++) s += arr[i];
  return s / (b - a);
}
/** Python's f"{x:.Nf}": exact binary value, but exact halves go to even (JS toFixed goes up). */
export function fmtPy(x, d) {
  const scaled = x * 10 ** d;                       // exact for halves when d <= 1 (x.5, x.25, x.75)
  const isHalf = d <= 1 && Number.isInteger(x * 2 * 10 ** d) && !Number.isInteger(scaled)
    && (d === 0 || Number.isInteger(x * 4));
  if (isHalf) {
    const f = Math.floor(scaled);
    return ((f % 2 === 0 ? f : f + 1) / 10 ** d).toFixed(d);
  }
  return x.toFixed(d);
}
const fmt1 = (x) => fmtPy(x, 1);

// ---- FFT (radix-2, in place) ---------------------------------------------
export function makeFFT(n) {
  const levels = Math.log2(n) | 0;
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0, x = i; b < levels; b++, x >>= 1) r = (r << 1) | (x & 1);
    rev[i] = r;
  }
  // twiddles per stage, stored contiguously: the stage with half-size h uses tc/ts[h + j], j < h
  const tc = new Float64Array(n), ts = new Float64Array(n);
  for (let h = 1; h < n; h <<= 1) {
    for (let j = 0; j < h; j++) {
      const k = j * (n / (2 * h));
      tc[h + j] = Math.cos(2 * Math.PI * k / n);
      ts[h + j] = Math.sin(2 * Math.PI * k / n);
    }
  }
  return function fft(re, im) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let a = 0; a < n; a += 2) {                  // first stage: twiddle 1
      const b = a + 1, tr = re[b], ti = im[b];
      re[b] = re[a] - tr; im[b] = im[a] - ti;
      re[a] += tr; im[a] += ti;
    }
    for (let size = 4; size <= n; size <<= 1) {
      const half = size >> 1;
      for (let i = 0; i < n; i += size) {
        for (let j = 0; j < half; j++) {
          const a = i + j, b = a + half, c = tc[half + j], s = ts[half + j];
          const tr = re[b] * c + im[b] * s;
          const ti = -re[b] * s + im[b] * c;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  };
}

// ---- band layout -----------------------------------------------------------
export function bandLayout(sampleRate) {
  const nyq = sampleRate / 2.0;
  const nb = FFT_SIZE / 2 + 1;
  const stop = nyq - 100.0 + 1e-9;
  const nEdges = Math.max(0, Math.ceil((stop - SEARCH_START_HZ) / BAND_HZ));
  const edges = [];
  for (let i = 0; i < nEdges; i++) edges.push(SEARCH_START_HZ + i * BAND_HZ);
  if (edges.length < 2) return { starts: [], end: 0, counts: [], centres: [] };
  // searchsorted(freqs, edge) with freqs[k] = k * sr / N
  const binHz = sampleRate / FFT_SIZE;
  const idx = edges.map((e) => Math.min(nb, Math.max(0, Math.ceil(e / binHz - 1e-12))));
  const starts = [], counts = [], centres = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const c = idx[i + 1] - idx[i];
    if (c > 0) { starts.push(idx[i]); counts.push(c); centres.push((edges[i] + edges[i + 1]) / 2); }
  }
  return { starts, end: idx[idx.length - 1], counts, centres };
}

function bandsOf(db, off, layout, out) {
  const { starts, counts } = layout;
  for (let j = 0; j < starts.length; j++) {
    let s = 0;
    const a = off + starts[j], b = a + counts[j];
    for (let i = a; i < b; i++) s += db[i];
    out[j] = s / counts[j];
  }
  return out;
}

// ---- spectra ---------------------------------------------------------------
/**
 * Accumulate mean-dB spectra per 5 s block and per-frame band levels.
 * channels: Float32Array[] (all the same length)
 */
export function computeSpectra(channels, sampleRate, { keepSpectrogram = false, progress = null } = {}) {
  const N = FFT_SIZE, H = HOP, nb = N / 2 + 1;
  const nch = channels.length;
  const len = channels[0].length;
  const win = new Float64Array(N);
  let wsum = 0;
  for (let i = 0; i < N; i++) { win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)); wsum += win[i]; }
  const norm2 = (2.0 / wsum) ** 2;
  const binHz = sampleRate / N;
  const nyq = sampleRate / 2;
  const r0 = Math.ceil(REF_BAND[0] / binHz - 1e-12);
  const r1 = Math.min(nb, Math.ceil(Math.min(REF_BAND[1], nyq) / binHz - 1e-12));
  const layout = bandLayout(sampleRate);
  const nBands = layout.starts.length;
  const blockLen = Math.floor(BLOCK_SECONDS * sampleRate);
  const colLen = Math.floor(SPECTRO_COLUMN_SECONDS * sampleRate);
  const nFrames = len >= N ? Math.floor((len - N) / H) + 1 : 0;
  const nBlocks = Math.floor(len / blockLen) + 1;
  const width = Math.floor(nb / SPECTRO_BIN_GROUP);

  const blockSum = Array.from({ length: nBlocks }, () => null);
  const blockN = new Int32Array(nBlocks);
  const frameBands = new Float32Array(nFrames * Math.max(1, nBands));
  const frameRef = new Float32Array(nFrames);
  const frameBlock = new Int32Array(nFrames);
  let kept = 0;
  let colSum = null, colN = null, nCols = 0;
  if (keepSpectrogram) {
    nCols = Math.floor(len / colLen) + 1;
    colSum = new Float32Array(nCols * width);
    colN = new Int32Array(nCols);
  }

  const fft = makeFFT(N);
  const re = new Float64Array(N), im = new Float64Array(N);
  const power = new Float64Array(nb);
  const db = new Float64Array(nb);
  const bandTmp = new Float64Array(nBands);
  const floorP = Math.pow(10, DB_FLOOR / 10);

  for (let f = 0; f < nFrames; f++) {
    const start = f * H;
    let sq = 0;
    for (let c = 0; c < nch; c++) {
      const x = channels[c];
      for (let i = start, e = start + N; i < e; i++) sq += x[i] * x[i];
    }
    const rms = Math.sqrt(sq / (nch * N));
    if (progress && (f & 127) === 0) progress(f / nFrames);
    if (rms < SILENCE_RMS) continue;

    power.fill(0);
    // two real channels per complex FFT: X = FFT(a + i b)
    for (let c = 0; c < nch; c += 2) {
      const a = channels[c], b = c + 1 < nch ? channels[c + 1] : null;
      for (let i = 0; i < N; i++) {
        re[i] = a[start + i] * win[i];
        im[i] = b ? b[start + i] * win[i] : 0;
      }
      fft(re, im);
      for (let k = 0; k < nb; k++) {
        const kk = (N - k) % N;
        const xr = re[k], xi = im[k], yr = re[kk], yi = -im[kk];   // conj(X[N-k])
        const ar = (xr + yr) / 2, ai = (xi + yi) / 2;            // A = (X + conj X[N-k]) / 2
        power[k] += ar * ar + ai * ai;
        if (b) {
          const br = (xi - yi) / 2, bi = -(xr - yr) / 2;         // B = (X - conj X[N-k]) / 2i
          power[k] += br * br + bi * bi;
        }
      }
    }
    for (let k = 0; k < nb; k++) {
      const p = power[k] / nch * norm2;
      db[k] = 10.0 * Math.log10(p > floorP ? p : floorP);
    }
    const blk = Math.floor(start / blockLen);
    if (!blockSum[blk]) blockSum[blk] = new Float64Array(nb);
    const bs = blockSum[blk];
    for (let k = 0; k < nb; k++) bs[k] += db[k];
    blockN[blk]++;
    if (nBands) {
      bandsOf(db, 0, layout, bandTmp);
      frameBands.set(bandTmp, kept * nBands);
    }
    frameRef[kept] = mean(db, r0, r1);
    frameBlock[kept] = blk;
    kept++;
    if (keepSpectrogram) {
      const col = Math.floor(start / colLen), off = col * width;
      for (let w = 0; w < width; w++) {
        let s = 0;
        for (let g = 0; g < SPECTRO_BIN_GROUP; g++) s += db[w * SPECTRO_BIN_GROUP + g];
        colSum[off + w] += s / SPECTRO_BIN_GROUP;
      }
      colN[col]++;
    }
  }
  if (progress) progress(1);

  let spectrogram = null;
  if (keepSpectrogram) {
    spectrogram = { cols: nCols, rows: width, data: new Float32Array(nCols * width).fill(DB_FLOOR) };
    for (let c = 0; c < nCols; c++) {
      if (!colN[c]) continue;
      for (let w = 0; w < width; w++) spectrogram.data[c * width + w] = colSum[c * width + w] / colN[c];
    }
  }
  return {
    sampleRate, layout, nBands, blockSum, blockN,
    analysedSeconds: len / sampleRate,
    frameBands: frameBands.subarray(0, kept * nBands),
    frameRef: frameRef.subarray(0, kept),
    frameBlock: frameBlock.subarray(0, kept),
    kept, spectrogram,
  };
}

// ---- per-slice evidence ----------------------------------------------------
function bandCorrelation(sd, sel) {
  const nB = sd.nBands;
  const idx = [];
  for (let i = 0; i < sd.kept; i++) if (sel[i]) idx.push(i);
  const out = new Float64Array(nB).fill(NaN);
  if (idx.length < 8) return out;
  let mx = 0;
  for (const i of idx) mx += sd.frameRef[i];
  mx /= idx.length;
  let sx = 0;
  const x = new Float64Array(idx.length);
  idx.forEach((i, n) => { x[n] = sd.frameRef[i] - mx; sx += x[n] * x[n]; });
  sx = Math.sqrt(sx);
  if (sx < 1e-6) return out;
  for (let b = 0; b < nB; b++) {
    let my = 0;
    for (const i of idx) my += sd.frameBands[i * nB + b];
    my /= idx.length;
    let sxy = 0, syy = 0;
    idx.forEach((i, n) => {
      const y = sd.frameBands[i * nB + b] - my;
      sxy += x[n] * y; syy += y * y;
    });
    const sy = Math.sqrt(syy);
    let c = sxy / (sx * sy);
    if (sy < 1e-6 || !Number.isFinite(c)) c = 0.0;
    out[b] = c;
  }
  return out;
}

export function analyseSlice(spec, sd, sel) {
  const sr = sd.sampleRate, nyq = sr / 2.0;
  const binHz = sr / FFT_SIZE;
  const nb = FFT_SIZE / 2 + 1;
  const r0 = Math.ceil(REF_BAND[0] / binHz - 1e-12);
  const r1 = Math.min(nb, Math.ceil(Math.min(REF_BAND[1], nyq) / binHz - 1e-12));
  const reference = r1 > r0 ? mean(spec, r0, r1) : mean(spec);
  const k = CLIFF_SIDE_BANDS;
  const { centres } = sd.layout;
  const n = centres.length;
  if (n < 2 * k + 2) {
    return { edge_hz: nyq, drop_db: 0, floor_depth_db: 0, floor_spread_db: 0, corr_below: NaN,
      corr_above: NaN, pre_level_db: 0, has_floor_region: false, ceiling_hz: nyq,
      encoder_cut: false, reason: "band too narrow" };
  }
  const bands = bandsOf(spec, 0, sd.layout, new Float64Array(n));
  const cs = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + bands[i];
  let bestDrop = -Infinity, bestI = k;
  for (let i = k; i < n - k; i++) {
    const d = (cs[i] - cs[i - k]) / k - (cs[i + 1 + k] - cs[i + 1]) / k;
    if (d > bestDrop) { bestDrop = d; bestI = i; }
  }
  const edge = centres[bestI];

  const floorIdx = [];
  for (let i = 0; i < n; i++) if (centres[i] >= edge + 300.0) floorIdx.push(i);
  const hasFloor = floorIdx.length >= 3;
  let floorDepth = 0.0, floorSpread = 99.0;
  if (hasFloor) {
    const fb = floorIdx.map((i) => bands[i]);
    const fm = mean(fb);
    floorDepth = reference - fm;
    floorSpread = Math.sqrt(mean(fb.map((v) => (v - fm) ** 2)));
  }

  const corr = bandCorrelation(sd, sel);
  const allNaN = corr.every((c) => Number.isNaN(c));
  const belowIdx = [];
  for (let i = 0; i < n; i++) if (centres[i] >= edge - 1500 && centres[i] <= edge - 300) belowIdx.push(i);
  const corrBelow = belowIdx.length && !allNaN ? nanMedian(belowIdx.map((i) => corr[i])) : NaN;
  const corrAbove = hasFloor && !allNaN ? nanMedian(floorIdx.map((i) => corr[i])) : NaN;

  const preIdx = [];
  for (let i = 0; i < n; i++) if (centres[i] >= edge - 1000 && centres[i] <= edge - 300) preIdx.push(i);
  const preLevel = preIdx.length ? mean(preIdx.map((i) => bands[i])) - reference : 0.0;

  let ceiling = SEARCH_START_HZ;
  for (let i = n - 1; i >= 0; i--) {
    if (bands[i] >= reference - CONTENT_DB_BELOW_REF) { ceiling = centres[i] + BAND_HZ / 2; break; }
  }

  let reason = "";
  if (bestDrop >= CLIFF_MIN_DROP_DB && hasFloor) {
    if (floorDepth >= SILENCE_DEPTH_DB) reason = "digital silence above cliff";
    else if (floorSpread <= FLAT_FLOOR_SPREAD_DB && floorDepth >= FLAT_FLOOR_DEPTH_DB) reason = "flat noise floor above cliff";
    else if (!Number.isNaN(corrAbove) && !Number.isNaN(corrBelow)
      && corrAbove <= DEAD_CORR_MAX && corrBelow - corrAbove >= CORR_CONTRAST_MIN) {
      reason = "only static noise (e.g. dither) above cliff";
    }
  }
  return { edge_hz: edge, drop_db: bestDrop, floor_depth_db: floorDepth, floor_spread_db: floorSpread,
    corr_below: corrBelow, corr_above: corrAbove, pre_level_db: preLevel, has_floor_region: hasFloor,
    ceiling_hz: ceiling, encoder_cut: !!reason, reason };
}

export function groupBlocks(sd) {
  const valid = [];
  for (let b = 0; b < sd.blockN.length; b++) if (sd.blockSum[b] && sd.blockN[b] > 0) valid.push(b);
  if (!valid.length) return [];
  const nSlices = Math.min(MAX_SLICES, Math.max(1, pyRound(valid.length / 3)));
  // numpy.array_split
  const base = Math.floor(valid.length / nSlices), extra = valid.length % nSlices;
  const out = [];
  let p = 0;
  const nb = FFT_SIZE / 2 + 1;
  for (let s = 0; s < nSlices; s++) {
    const g = valid.slice(p, p + base + (s < extra ? 1 : 0));
    p += g.length;
    if (!g.length) continue;
    let tot = 0;
    const spec = new Float64Array(nb);
    for (const b of g) {
      tot += sd.blockN[b];
      const bs = sd.blockSum[b];
      for (let i = 0; i < nb; i++) spec[i] += bs[i];
    }
    for (let i = 0; i < nb; i++) spec[i] /= tot;
    const gs = new Set(g);
    const sel = new Uint8Array(sd.kept);
    for (let i = 0; i < sd.kept; i++) sel[i] = gs.has(sd.frameBlock[i]) ? 1 : 0;
    out.push({ spec, sel });
  }
  return out;
}

export function equivalentMp3Bitrate(cutoffHz) {
  let best = null;
  for (const [kbps, lp] of MP3_EQUIVALENCE) if (cutoffHz >= lp) best = kbps;
  return best;
}

export function classify(evidence, nyq, minCutoff) {
  const n = evidence.length;
  const cuts = evidence.filter((e) => e.encoder_cut).map((e) => e.edge_hz);
  const cutMed = median(cuts);
  const agreeing = cuts.filter((c) => Math.abs(c - cutMed) <= SLICE_AGREE_HZ);
  const votesNeeded = Math.max(1, Math.ceil(n / 2));
  const signature = agreeing.length >= votesNeeded;
  const cutoff = signature ? median(agreeing) : null;
  const medDrop = median(evidence.map((e) => e.drop_db));
  const withFloor = evidence.filter((e) => e.has_floor_region);
  const medDepth = withFloor.length ? median(withFloor.map((e) => e.floor_depth_db)) : 0.0;
  const medCeiling = median(evidence.map((e) => e.ceiling_hz));
  const out = { signature, slice_cutoffs: evidence.map((e) => (e.encoder_cut ? e.edge_hz : e.ceiling_hz)),
    drop: medDrop, depth: medDepth, agree: agreeing.length, n,
    pre: median(evidence.map((e) => e.pre_level_db)),
    corr_above: nanMedian(evidence.map((e) => e.corr_above)) };

  if (signature) {
    const sig = evidence.filter((e) => e.encoder_cut);
    const counts = new Map();
    for (const e of sig) counts.set(e.reason, (counts.get(e.reason) || 0) + 1);
    out.reason = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const agreeFrac = agreeing.length / n;
    const sigDrop = median(sig.map((e) => e.drop_db));
    const sigDepth = median(sig.map((e) => e.floor_depth_db));
    let conf = 0.55 + 0.2 * agreeFrac + 0.1 * Math.min(1.0, sigDrop / 40)
      + 0.1 * Math.min(1.0, Math.max(0.0, sigDepth - 35) / 40);
    out.drop = sigDrop; out.depth = sigDepth;
    const pre = median(sig.map((e) => e.pre_level_db));
    out.pre = pre;
    out.corr_above = nanMedian(sig.map((e) => e.corr_above));
    if (cutoff < minCutoff && pre < QUIET_PRECLIFF_DB) {
      return Object.assign(out, { signature: false, classification: "limited-bandwidth", cutoff,
        bitrate: "Unknown (highs too quiet to judge)", confidence: 0.5,
        reason: `cliff only where content was already ${fmtPy(-pre, 0)} dB down (inaudible highs dropped)` });
    }
    let cls, bitrate;
    if (cutoff >= 21000) {
      cls = nyq - cutoff >= 1500 && nyq > 24500 ? "lossless-upsampled" : "lossless";
      bitrate = cls === "lossless" ? "Lossless" : "Lossless (upsampled)";
      conf = Math.min(conf, 0.85);
    } else if (cutoff >= minCutoff) {
      cls = "high-320"; bitrate = "~320 kbps class (or lossless with steep filter)";
      conf = Math.min(conf, 0.75);
    } else if (cutoff >= BORDERLINE_CUTOFF_HZ) {
      cls = "high-256"; bitrate = "~224-256 kbps / V0 class";
    } else if (cutoff >= 17200) {
      cls = "medium"; bitrate = "~160-192 kbps class";
    } else if (cutoff >= 15800) {
      cls = "low"; bitrate = "~128 kbps class";
    } else {
      cls = "very-low"; bitrate = "below 128 kbps class";
    }
    return Object.assign(out, { classification: cls, cutoff, bitrate, confidence: Math.min(0.95, conf) });
  }

  out.reason = medDrop >= CLIFF_MIN_DROP_DB ? "sharp drop but content above it follows the music" : "no sharp cliff";
  if (medCeiling >= 0.95 * nyq || medCeiling >= 21000) {
    Object.assign(out, { classification: "lossless", cutoff: medCeiling, bitrate: "Lossless",
      confidence: medCeiling >= 0.95 * nyq ? 0.8 : 0.7 });
  } else if (medCeiling >= minCutoff) {
    Object.assign(out, { classification: "high-320", cutoff: medCeiling,
      bitrate: "No encoder cut-off found; content reaches 320 class range", confidence: 0.6 });
  } else {
    Object.assign(out, { classification: "limited-bandwidth", cutoff: medCeiling,
      bitrate: "Unknown (limited bandwidth)", confidence: 0.5 });
  }
  return out;
}

// ---- result --------------------------------------------------------------
export function newResult(path, meta = {}) {
  return {
    path, verdict: ERROR, classification: "", quality_label: "", estimated_bitrate: "",
    equivalent_mp3_kbps: null, cutoff_hz: null, encoder_signature: false, confidence: 0.0,
    is_fake: false, summary: "", notes: [], codec: meta.codec || "", container: meta.container || "",
    sample_rate: meta.sampleRate || 0, channels: meta.channels || 0,
    bits_per_sample: meta.bitsPerSample || null,
    declared_bitrate_kbps: meta.declaredBitrateKbps ? pyRound(meta.declaredBitrateKbps, 1) : null,
    duration_s: meta.duration || 0.0, analysed_s: 0.0, slice_cutoffs_hz: [], cliff_drop_db: null,
    floor_depth_db: null, high_freq_energy: "", detection: "",
    slices_agreeing: 0, slices_total: 0, pre_cliff_db: null, corr_above: null,
    lossless_check: "", effective_bits: null,
    bpm: null, bpm_confidence: null, key: "", camelot: "", key_confidence: null, energy: null, mood: "",
    loudness_lufs: null, true_peak_dbtp: null, plr_db: null, stereo_width_pct: null, phase_correlation: null,
    out_of_phase_pct: null, bass_pct: null, mid_pct: null, treble_pct: null,
    error: "",
    checked_at: new Date().toISOString().slice(0, 19),
  };
}

/**
 * Analyse decoded PCM.
 * meta: {codec, container, sampleRate, channels, bitsPerSample, declaredBitrateKbps, duration}
 * opts: {minCutoff, maxSeconds, keepSpectrogram, progress, stage, features (default true)}
 *   progress(p): 0..1 while computing spectra; stage(name): called with "features" before the track info
 * Returns {result, spectrogram, meanSpectrum}
 */
export function analysePCM(path, channels, meta, opts = {}) {
  const minCutoff = opts.minCutoff || DEFAULT_MIN_CUTOFF_HZ;
  const res = newResult(path, meta);
  let spectrogram = null, meanSpectrum = null;
  try {
    if (!res.sample_rate) throw new Error("unknown sample rate");
    if (!channels.length || !channels[0].length) throw new Error("no audio decoded");
    let chs = channels;
    if (opts.maxSeconds) {
      const n = Math.min(chs[0].length, Math.floor(opts.maxSeconds * res.sample_rate));
      chs = chs.map((c) => c.subarray(0, n));
    }
    let orBits = 0;
    for (const c of chs) for (let i = 0; i < c.length; i++) orBits |= Math.round(c[i] * 8388608);
    const sd = computeSpectra(chs, res.sample_rate, { keepSpectrogram: !!opts.keepSpectrogram, progress: opts.progress });
    res.analysed_s = pyRound(sd.analysedSeconds, 1);
    if (opts.features !== false) {
      if (opts.stage) opts.stage("features");
      Object.assign(res, trackFeatures(chs, res.sample_rate));
    }
    spectrogram = sd.spectrogram;
    meanSpectrum = meanOfBlocks(sd);
    const slices = groupBlocks(sd);
    const nyq = res.sample_rate / 2.0;
    if (!slices.length) {
      res.verdict = INCONCLUSIVE; res.classification = "silent";
      res.quality_label = QUALITY_LABELS.silent;
      res.summary = "No audible content found to analyse.";
      return { result: res, spectrogram, meanSpectrum };
    }
    const evidence = slices.map(({ spec, sel }) => analyseSlice(spec, sd, sel));
    const c = classify(evidence, nyq, minCutoff);
    res.classification = c.classification;
    res.quality_label = QUALITY_LABELS[c.classification];
    res.cutoff_hz = pyRound(c.cutoff);
    res.estimated_bitrate = c.bitrate;
    res.encoder_signature = c.signature;
    res.confidence = pyRound(c.confidence, 2);
    res.slice_cutoffs_hz = c.slice_cutoffs.map((x) => pyRound(x));
    res.cliff_drop_db = pyRound(c.drop, 1);
    res.floor_depth_db = pyRound(c.depth, 1);
    res.detection = c.reason;
    res.slices_agreeing = c.agree; res.slices_total = c.n;
    res.pre_cliff_db = pyRound(c.pre, 1);
    res.corr_above = Number.isNaN(c.corr_above) ? null : pyRound(c.corr_above, 2);
    const d = c.depth;
    res.high_freq_energy = c.signature
      ? (d >= 75 ? "none" : d >= 55 ? "weak" : d >= 35 ? "moderate" : "strong") : "n/a";
    res.equivalent_mp3_kbps = ["lossless", "lossless-upsampled"].includes(res.classification)
      ? 320 : equivalentMp3Bitrate(res.cutoff_hz);
    if (res.classification === "limited-bandwidth") res.equivalent_mp3_kbps = null;
    res.effective_bits = effectiveBits(orBits, res);
    decideVerdict(res, minCutoff);
  } catch (e) {
    res.verdict = ERROR;
    res.error = String(e && e.message ? e.message : e);
    res.summary = `Could not analyse: ${res.error}`;
  }
  return { result: res, spectrogram, meanSpectrum };
}

function meanOfBlocks(sd) {
  const nb = FFT_SIZE / 2 + 1;
  const m = new Float32Array(nb);
  let tot = 0;
  for (let b = 0; b < sd.blockN.length; b++) {
    if (!sd.blockSum[b]) continue;
    tot += sd.blockN[b];
    for (let i = 0; i < nb; i++) m[i] += sd.blockSum[b][i];
  }
  if (!tot) return null;
  for (let i = 0; i < nb; i++) m[i] /= tot;
  return m;
}

/** Bits per sample really in use (lossless integer audio up to 24 bits). */
export function effectiveBits(orBits, res) {
  const bits = res.bits_per_sample;
  if (!isLosslessCodec(res.codec) || res.codec.startsWith("pcm_f") || !bits || bits > 24
    || res.channels > 2 || orBits === 0) return null;
  const tz = 31 - Math.clz32(orBits & -orBits);
  return Math.max(1, Math.min(bits, 24 - tz));
}

/** Extra verdict for lossless containers: is the lossless file itself genuine? */
function losslessCheck(res) {
  if (!isLosslessCodec(res.codec) || res.verdict === ERROR || res.classification === "silent") return;
  const cls = res.classification, cut = res.cutoff_hz || 0;
  const khz = `${fmt1(cut / 1000)} kHz`;
  const bits = res.bits_per_sample, eff = res.effective_bits;
  const padded = !!(eff && bits && bits >= 20 && eff < bits);
  if (res.is_fake) res.lossless_check = "lossy-source";
  else if (cls === "high-320" && res.encoder_signature) {
    res.lossless_check = "likely-lossy-source";
    res.notes.push(`PROBABLY NOT LOSSLESS: sharp cut-off at ${khz} with nothing above it, like a `
      + "320 kbps MP3/AAC. Genuine 44.1/48 kHz lossless usually reaches 21-22 kHz "
      + "(a steep mastering filter looks the same)");
  } else if (cls === "lossless-upsampled" || (res.sample_rate > 48000 && cut < 24500 && cls === "lossless")) {
    res.lossless_check = "upsampled";
  } else if (cls === "limited-bandwidth" || cls === "low-sample-rate") res.lossless_check = "unclear";
  else if (padded) res.lossless_check = "padded-bit-depth";
  else res.lossless_check = "genuine";
  if (padded) {
    res.notes.push(`PADDED BIT DEPTH: ${bits}-bit file only uses ${eff} bits `
      + `(the lowest ${bits - eff} bits of every sample are zero)`);
  }
}

export function decideVerdict(res, minCutoff) {
  const cls = res.classification, cut = res.cutoff_hz || 0;
  const khz = `${fmt1(cut / 1000)} kHz`;
  const nyq = res.sample_rate / 2;
  if (["lossless", "lossless-upsampled", "high-320"].includes(cls)) res.verdict = PASS;
  else if (cls === "high-256") res.verdict = BORDERLINE;
  else if (cls === "limited-bandwidth") res.verdict = INCONCLUSIVE;
  else res.verdict = FAIL;

  if (cls === "lossless") {
    res.summary = `Content extends to ${khz} with no lossy-encoder cut-off. At least as good as a 320 kbps MP3.`;
  } else if (cls === "lossless-upsampled") {
    res.summary = `Content stops at a resampler-style wall at ${khz}: lossless 44.1/48 kHz `
      + "audio upsampled to a higher rate. Fine versus 320 kbps, but not true hi-res.";
  } else if (cls === "high-320") {
    res.summary = res.encoder_signature
      ? `Sharp cut-off at ${khz}, where a 320 kbps MP3 cuts (a steep mastering filter looks the same). On par with 320 kbps.`
      : `Content reaches ${khz} with no encoder cliff. On par with 320 kbps.`;
  } else if (cls === "high-256") {
    res.summary = `Sharp cut-off at ${khz}: typical of 224-256 kbps / VBR V0 encodes, slightly `
      + "below where 320 kbps encoders cut (20+ kHz). Audibly close, but not proven 320.";
  } else if (cls === "limited-bandwidth" && res.detection.startsWith("cliff only")) {
    res.summary = `Content stops at ${khz}, but the highs just below were already extremely quiet. `
      + "Encoders drop such inaudible content at any bitrate (dark/quiet recordings do "
      + "this even at 320 kbps), so the bitrate can't be determined from the spectrum.";
  } else if (cls === "limited-bandwidth") {
    res.summary = `High frequencies fade out around ${khz} without the sharp cliff + silence `
      + "an encoder leaves. Likely a dark/old/lo-fi master rather than a transcode; "
      + "check the spectrogram if provenance matters.";
  } else {
    const above = {
      "digital silence above cliff": "digital silence",
      "flat noise floor above cliff": "only a flat noise floor",
      "only static noise (e.g. dither) above cliff": "only static noise (dither)",
    }[res.detection] || "nothing musical";
    res.summary = `Lossy encoder cut-off at ${khz} with ${above} above it: consistent with a `
      + `${res.estimated_bitrate} source. Below 320 kbps quality.`;
  }

  const declared = res.declared_bitrate_kbps || 0;
  const lossyMeasured = res.encoder_signature && ["high-256", "medium", "low", "very-low"].includes(cls);
  if ((res.verdict === FAIL || res.verdict === BORDERLINE) && lossyMeasured) {
    if (isLosslessCodec(res.codec)) {
      res.is_fake = true;
      res.notes.push(`FAKE LOSSLESS: ${res.codec} file contains audio from a lossy ${res.estimated_bitrate} source`);
    } else if (declared >= 300) {
      res.is_fake = true;
      res.notes.push(`FAKE BITRATE: declared ${fmtPy(declared, 0)} kbps but audio looks like `
        + `${res.estimated_bitrate} (transcoded / upscaled)`);
    }
  }
  if (res.codec === "mp3" && declared && res.verdict === PASS) {
    if (res.channels === 1 && declared >= 150) {
      res.notes.push(`Mono file: ${fmtPy(declared, 0)} kbps mono is like ${fmtPy(2 * declared, 0)} kbps stereo`);
    } else if (res.channels === 1) {
      res.notes.push(`Mono file at ${fmtPy(declared, 0)} kbps: full bandwidth, but other compression artefacts are possible`);
    } else if (declared < 300) {
      res.notes.push(`Declared bitrate is only ${fmtPy(declared, 0)} kbps (VBR average?); the spectrum shows no low-pass`);
    }
  } else if (res.channels === 1 && res.verdict !== ERROR) {
    res.notes.push("Mono file");
  }

  if (nyq < 20000) {
    res.verdict = FAIL;
    res.classification = "low-sample-rate";
    res.quality_label = QUALITY_LABELS["low-sample-rate"];
    res.equivalent_mp3_kbps = equivalentMp3Bitrate(Math.min(cut, nyq));
    res.estimated_bitrate = "n/a";
    res.summary = `Sample rate ${res.sample_rate} Hz can't hold anything above `
      + `${fmtPy(nyq / 1000, 2)} kHz; a 320 kbps MP3 keeps up to ~20 kHz.`;
  }
  if (res.sample_rate > 48000 && cls !== "lossless-upsampled" && cut < 24500) {
    res.notes.push(`${res.sample_rate} Hz file has no content above ${khz}: not true hi-res`);
  }
  if (res.analysed_s && res.analysed_s < 10) {
    res.confidence = pyRound(res.confidence * 0.8, 2);
    res.notes.push("Very short audio: lower confidence");
  }
  losslessCheck(res);
}

// ---- CSV -----------------------------------------------------------------
export function toCSV(results) {
  const esc = (v) => {
    if (v === null || v === undefined) return "";
    if (typeof v === "boolean") return v ? "True" : "False";
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [CSV_FIELDS.join(",")];
  for (const r of results) {
    const row = { ...r, notes: (r.notes || []).join(" | "),
      slice_cutoffs_hz: (r.slice_cutoffs_hz || []).map((x) => String(Math.trunc(x))).join(" ") };
    rows.push(CSV_FIELDS.map((f) => esc(row[f])).join(","));
  }
  return "﻿" + rows.join("\r\n") + "\r\n";
}
