// Track features: tempo, key (Camelot), energy and mood, and a mix report
// (loudness, true peak, stereo image, frequency balance).
//
// Line-by-line port of track_features.py (the reference). The Python version streams;
// this one gets the whole decoded track, with the same results.
// Change both together and run `node web/test.mjs <folder>`.
import { makeFFT, pyRound } from "./core.js?v=1.2.2";

// ---- tempo and key ----------------------------------------------------------
export const ANALYSIS_RATE = 11025;
export const DECIM_TAPS_PER_STEP = 16;
export const MAX_TONAL_SECONDS = 600.0;
export const MIN_TONAL_SECONDS = 10.0;
export const ONSET_FFT = 1024;
export const ONSET_HOP = 128;
export const ONSET_DETREND_SECONDS = 0.4;
export const BPM_MIN = 60.0;
export const BPM_MAX = 200.0;
export const BPM_STEPS_PER_BPM = 20;
export const BPM_BEATS = 8;
export const BPM_PRIOR_CENTRE = 120.0;
export const BPM_PRIOR_OCTAVES = 1.0;
export const BPM_DOUBLE_RATIO = 0.8;
export const PULSE_NOISE = 0.3;
export const PULSE_RANGE = 0.4;
export const BPM_MIN_CONFIDENCE = 0.1;
export const KEY_MIN_CONFIDENCE = 0.45;
export const CHROMA_FFT = 8192;
export const CHROMA_HOP = 4096;
export const CHROMA_MIN_HZ = 55.0;
export const CHROMA_MAX_HZ = 2000.0;
export const CHROMA_SILENCE_RMS = Math.pow(10, -50 / 20);
export const NOTE_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
export const KEY_PROFILE_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
export const KEY_PROFILE_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

// ---- loudness and mix -------------------------------------------------------
export const SEGMENT_SECONDS = 0.1;
export const GATE_ABSOLUTE_LUFS = -70.0;
export const GATE_RELATIVE_LU = -10.0;
export const TP_PHASES = 4;
export const TP_TAPS = 16;
export const STEREO_MIN_MS = Math.pow(10, -50 / 10);
export const BALANCE_EDGES_HZ = [20.0, 250.0, 4000.0];

const clip01 = (x) => Math.min(1.0, Math.max(0.0, x));

function biquadPower(b, a, w) {
  const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = b[0] + b[1] * c1 + b[2] * c2, ni = -(b[1] * s1 + b[2] * s2);
  const dr = a[0] + a[1] * c1 + a[2] * c2, di = -(a[1] * s1 + a[2] * s2);
  return (nr * nr + ni * ni) / (dr * dr + di * di);
}

/** |H(f)|^2 of the BS.1770 K-weighting filter (shelf + high-pass, as libebur128 designs them). */
export function kWeightingPower(freq, sr) {
  let f0 = 1681.974450955533, q = 0.7071752369554196;
  const gain = 3.999843853973347;
  let k = Math.tan(Math.PI * f0 / sr);
  const vh = Math.pow(10.0, gain / 20.0);
  const vb = Math.pow(vh, 0.4996667741545416);
  let a0 = 1.0 + k / q + k * k;
  const shelfB = [(vh + vb * k / q + k * k) / a0, 2.0 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0];
  const shelfA = [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0];
  f0 = 38.13547087602444; q = 0.5003270373238773;
  k = Math.tan(Math.PI * f0 / sr);
  a0 = 1.0 + k / q + k * k;
  const hpB = [1.0, -2.0, 1.0];
  const hpA = [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0];
  const w = 2.0 * Math.PI * freq / sr;
  return biquadPower(shelfB, shelfA, w) * biquadPower(hpB, hpA, w);
}

/** Interpolation kernels, one per phase: value at i + p/4 = sum_t x[i - 7 + t] * k[p][t]. */
export function truePeakKernels() {
  const half = TP_TAPS / 2;
  const out = [];
  for (let p = 0; p < TP_PHASES; p++) {
    const row = new Float64Array(TP_TAPS);
    for (let t = 0; t < TP_TAPS; t++) {
      const u = p / TP_PHASES - (t - (half - 1));
      const win = Math.abs(u) < half ? 0.5 + 0.5 * Math.cos(Math.PI * u / half) : 0.0;
      row[t] = (u === 0 ? 1.0 : Math.sin(Math.PI * u) / (Math.PI * u)) * win;
    }
    out.push(row);
  }
  return out;
}

export function decimationFilter(d) {
  if (d <= 1) return Float64Array.of(1);
  const m = DECIM_TAPS_PER_STEP * d + 1;
  const fc = 0.45 / d;
  const h = new Float64Array(m);
  let sum = 0;
  for (let k = 0; k < m; k++) {
    const x = 2.0 * fc * (k - (m - 1) / 2);
    const s = x === 0 ? 1.0 : Math.sin(Math.PI * x) / (Math.PI * x);
    h[k] = 2.0 * fc * s * (0.5 - 0.5 * Math.cos(2.0 * Math.PI * k / (m - 1)));
    sum += h[k];
  }
  for (let k = 0; k < m; k++) h[k] /= sum;
  return h;
}

/** Camelot wheel code: 8B = C major, 8A = A minor. */
export function camelot(pc, minor) {
  const majorPc = minor ? (pc + 3) % 12 : pc;
  return `${(7 * majorPc + 7) % 12 + 1}${minor ? "A" : "B"}`;
}

function hann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2.0 * Math.PI * i / n);
  return w;
}

function pearson(a, b) {
  let ma = 0, mb = 0;
  for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; }
  ma /= a.length; mb /= b.length;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    ab += x * y; aa += x * x; bb += y * y;
  }
  const den = Math.sqrt(aa * bb);
  return den > 0 ? ab / den : 0.0;
}

/**
 * channels: Float32Array per channel (only the first two are used), sampleRate in Hz.
 * Returns the Result fields of the track info and mix report.
 */
export function trackFeatures(channels, sampleRate) {
  const chs = channels.length >= 2 ? [channels[0], channels[1]] : [channels[0]];
  const tp = truePeak(chs);
  const seg = segmentStats(chs, sampleRate);
  const out = {};
  Object.assign(out, loudness(seg.z, tp));
  Object.assign(out, stereo(seg.lr, seg.size, chs.length));
  const total = seg.bands[0] + seg.bands[1] + seg.bands[2];
  const shares = seg.bands.map((b) => (total > 0 ? b / total : 0.0));
  [out.bass_pct, out.mid_pct, out.treble_pct] = total > 0 ? shares.map((s) => pyRound(100 * s, 1)) : [null, null, null];
  const { y, fs } = decimate(chs, sampleRate);
  const tonal = y.length >= MIN_TONAL_SECONDS * fs;
  let tempo = tonal ? tempoOf(y, fs) : null;
  let key = tonal ? keyOf(y, fs) : null;
  out.bpm_confidence = tempo ? pyRound(tempo.confidence, 2) : null;
  out.key_confidence = key ? pyRound(key.confidence, 2) : null;
  if (tempo && tempo.confidence < BPM_MIN_CONFIDENCE) tempo = null;
  if (key && key.confidence < KEY_MIN_CONFIDENCE) key = null;
  out.bpm = tempo ? pyRound(tempo.bpm, 2) : null;
  out.key = key ? key.name : "";
  out.camelot = key ? key.camelot : "";
  Object.assign(out, energyMood(out, tempo, key, total > 0 ? shares : null));
  return out;
}

// ---- true peak: 4x oversampled, zeros outside the signal ---------------------
function truePeak(chs) {
  const ker = truePeakKernels();
  let gain = 0;
  for (const row of ker) { let s = 0; for (const v of row) s += Math.abs(v); gain = Math.max(gain, s); }
  const half = TP_TAPS / 2, BLOCK = 64;
  let tp = 0.0;
  for (const x of chs) {
    const n = x.length;
    for (let i = 0; i < n; i++) { const a = Math.abs(x[i]); if (a > tp) tp = a; }
  }
  for (const x of chs) {
    const n = x.length;
    for (let b0 = -half; b0 < n; b0 += BLOCK) {
      const b1 = Math.min(n, b0 + BLOCK);
      // every interpolated value in this block is at most gain * (largest sample it uses)
      let mx = 0;
      for (let j = Math.max(0, b0 - (half - 1)); j < Math.min(n, b1 + half); j++) { const a = Math.abs(x[j]); if (a > mx) mx = a; }
      if (mx * gain <= tp) continue;
      for (let i = b0; i < b1; i++) {
        const base = i - (half - 1);
        for (let p = 1; p < TP_PHASES; p++) {
          const k = ker[p];
          let v = 0;
          if (base >= 0 && base + TP_TAPS <= n) {
            for (let t = 0; t < TP_TAPS; t++) v += x[base + t] * k[t];
          } else {
            for (let t = 0; t < TP_TAPS; t++) { const j = base + t; if (j >= 0 && j < n) v += x[j] * k[t]; }
          }
          v = Math.abs(v);
          if (v > tp) tp = v;
        }
      }
    }
  }
  return tp;
}

// ---- 100 ms segments: K-weighted power, band energies, L/R sums --------------
function segmentStats(chs, sr) {
  const size = Math.round(SEGMENT_SECONDS * sr);
  let n = 1;
  while (n < size) n *= 2;               // zero-padded: the K-filter's response dies out well within the padding
  const nb = n / 2 + 1;
  const kw = new Float64Array(nb), bandOf = new Int8Array(nb);
  const e = BALANCE_EDGES_HZ;
  for (let k = 0; k < nb; k++) {
    const f = k * (sr / n), fold = k === 0 || k === nb - 1 ? 1.0 : 2.0;
    kw[k] = kWeightingPower(f, sr) * fold / n;
    bandOf[k] = f < e[0] ? -1 : f < e[1] ? 0 : f < e[2] ? 1 : 2;
  }
  const fft = makeFFT(n);
  const re = new Float64Array(n), im = new Float64Array(n);
  const len = chs[0].length, count = Math.floor(len / size);
  const z = new Float64Array(count), bands = [0, 0, 0];
  const lr = chs.length >= 2 ? new Float64Array(count * 3) : null;
  const [L, R] = chs;
  for (let s = 0; s < count; s++) {
    const o = s * size;
    re.fill(0); im.fill(0);
    for (let i = 0; i < size; i++) { re[i] = L[o + i]; if (R) im[i] = R[o + i]; }
    fft(re, im);
    // two real channels in one complex FFT: |X_L|^2 + |X_R|^2 = (|Z_k|^2 + |Z_{n-k}|^2) / 2
    let zs = 0;
    for (let k = 0; k < nb; k++) {
      let p;
      if (k === 0 || k === n / 2) p = re[k] * re[k] + im[k] * im[k];
      else {
        const j = n - k;
        p = (re[k] * re[k] + im[k] * im[k] + re[j] * re[j] + im[j] * im[j]) / 2;
      }
      zs += p * kw[k];
      if (bandOf[k] >= 0) bands[bandOf[k]] += p * (k === 0 || k === nb - 1 ? 1.0 : 2.0) / n;
    }
    z[s] = zs / size;
    if (lr) {
      let ll = 0, rr = 0, x = 0;
      for (let i = o; i < o + size; i++) { ll += L[i] * L[i]; rr += R[i] * R[i]; x += L[i] * R[i]; }
      lr[3 * s] = ll; lr[3 * s + 1] = rr; lr[3 * s + 2] = x;
    }
  }
  return { z, lr, bands, size };
}

function loudness(z, tp) {
  const tpDb = tp > 0 ? pyRound(20 * Math.log10(tp), 1) : null;
  const res = { loudness_lufs: null, true_peak_dbtp: tpDb, plr_db: null };
  if (z.length < 4) return res;
  const nb = z.length - 3;
  const blocks = new Float64Array(nb), lk = new Float64Array(nb);
  for (let i = 0; i < nb; i++) {
    blocks[i] = (z[i] + z[i + 1] + z[i + 2] + z[i + 3]) / 4.0;
    lk[i] = -0.691 + 10.0 * Math.log10(blocks[i]);
  }
  let sum = 0, cnt = 0;
  for (let i = 0; i < nb; i++) if (lk[i] > GATE_ABSOLUTE_LUFS) { sum += blocks[i]; cnt++; }
  if (!cnt) return res;
  const rel = -0.691 + 10.0 * Math.log10(sum / cnt) + GATE_RELATIVE_LU;
  sum = 0; cnt = 0;
  for (let i = 0; i < nb; i++) if (lk[i] > GATE_ABSOLUTE_LUFS && lk[i] > rel) { sum += blocks[i]; cnt++; }
  const lufs = -0.691 + 10.0 * Math.log10(sum / cnt);
  res.loudness_lufs = pyRound(lufs, 1);
  if (tpDb !== null) res.plr_db = pyRound(20 * Math.log10(tp) - lufs, 1);
  return res;
}

function stereo(lr, size, nch) {
  const res = { stereo_width_pct: null, phase_correlation: null, out_of_phase_pct: null };
  if (nch < 2 || lr.length / 3 < 4) return res;
  const nseg = lr.length / 3;
  let ll = 0, rr = 0, x = 0, loud = 0, neg = 0;
  for (let i = 0; i + 3 < nseg; i++) {                 // 400 ms blocks
    let a = 0, b = 0, c = 0;
    for (let j = i; j < i + 4; j++) { a += lr[3 * j]; b += lr[3 * j + 1]; c += lr[3 * j + 2]; }
    if ((a + b) / (8 * size) < STEREO_MIN_MS) continue;
    ll += a; rr += b; x += c; loud++;
    if (c < 0) neg++;
  }
  if (!loud) return res;
  res.stereo_width_pct = pyRound(100.0 * (ll + rr - 2 * x) / (2 * (ll + rr)), 1);
  res.phase_correlation = ll * rr > 0 ? pyRound(x / Math.sqrt(ll * rr), 2) : null;
  res.out_of_phase_pct = pyRound(100.0 * neg / loud, 1);
  return res;
}

// ---- decimated mono for tempo and key ------------------------------------------
function decimate(chs, sr) {
  const d = Math.max(1, Math.floor(sr / ANALYSIS_RATE));
  const fs = sr / d;
  const h = decimationFilter(d), m = h.length;
  const len = chs[0].length;
  const dmax = Math.floor(MAX_TONAL_SECONDS * fs);
  const count = Math.max(0, Math.min(dmax, Math.floor((len - m) / d) + 1));
  const y = new Float64Array(count);
  const [L, R] = chs;
  for (let j = 0; j < count; j++) {
    const o = j * d;
    let v = 0;
    if (R) for (let k = 0; k < m; k++) v += (L[o + k] + R[o + k]) / 2 * h[k];
    else for (let k = 0; k < m; k++) v += L[o + k] * h[k];
    y[j] = v;
  }
  return { y, fs };
}

function tempoOf(y, fs) {
  const fr = fs / ONSET_HOP;
  const nFrames = Math.floor((y.length - ONSET_FFT) / ONSET_HOP) + 1;
  if (nFrames < 2) return null;
  const win = hann(ONSET_FFT);
  let wsum = 0;
  for (const v of win) wsum += v;
  const fft = makeFFT(ONSET_FFT), nb = ONSET_FFT / 2;
  const re = new Float64Array(ONSET_FFT), im = new Float64Array(ONSET_FFT);
  const flux = new Float64Array(nFrames);
  let prev = new Float64Array(nb), cur = new Float64Array(nb);
  const N = ONSET_FFT;
  for (let f = 0; f < nFrames; f += 2) {
    // two real frames in one complex FFT: frame f in re, frame f + 1 in im
    const o = f * ONSET_HOP, o2 = o + ONSET_HOP, two = f + 1 < nFrames;
    for (let i = 0; i < N; i++) { re[i] = y[o + i] * win[i]; im[i] = two ? y[o2 + i] * win[i] : 0; }
    fft(re, im);
    for (let g = 0; g < (two ? 2 : 1); g++) {
      let s = 0;
      for (let k = 1; k <= nb; k++) {
        const j = (N - k) % N;
        const xr = g ? (im[k] + im[j]) / 2 : (re[k] + re[j]) / 2;
        const xi = g ? (re[j] - re[k]) / 2 : (im[k] - im[j]) / 2;
        const v = Math.log1p(1000.0 * Math.sqrt(xr * xr + xi * xi) / wsum);
        cur[k - 1] = v;
        if (f + g > 0) s += Math.max(v - prev[k - 1], 0.0);    // spectral flux
      }
      flux[f + g] = s;
      [prev, cur] = [cur, prev];
    }
  }
  const w = pyRound(ONSET_DETREND_SECONDS * fr);
  const cs = new Float64Array(nFrames + 1);
  for (let i = 0; i < nFrames; i++) cs[i + 1] = cs[i] + flux[i];
  const onset = new Float64Array(nFrames);
  for (let i = 0; i < nFrames; i++) {
    const lo = Math.max(i - w, 0), hi = Math.min(i + w + 1, nFrames);
    onset[i] = Math.max(flux[i] - (cs[hi] - cs[lo]) / (hi - lo), 0.0);
  }
  const maxLag = Math.ceil(BPM_BEATS * fr * 60.0 / BPM_MIN) + 1;
  if (nFrames <= maxLag + 1) return null;
  const acf = new Float64Array(maxLag + 1);
  for (let lag = 0; lag <= maxLag; lag++) {
    let s = 0;
    for (let t = 0; t + lag < nFrames; t++) s += onset[t] * onset[t + lag];
    acf[lag] = s;
  }
  if (acf[0] <= 0) return null;
  const a0 = acf[0];
  for (let i = 0; i <= maxLag; i++) acf[i] /= a0;
  const at = (lag) => { const k = Math.floor(lag); return acf[k] + (acf[k + 1] - acf[k]) * (lag - k); };

  const steps = pyRound((BPM_MAX - BPM_MIN) * BPM_STEPS_PER_BPM);
  const bpms = [], comb = [], off = [];
  for (let i = 0; i <= steps; i++) bpms.push((BPM_MIN * BPM_STEPS_PER_BPM + i) / BPM_STEPS_PER_BPM);
  for (const bpm of bpms) {
    const period = 60.0 * fr / bpm;
    let c = 0.0, o = 0.0;
    for (let k = 1; k <= BPM_BEATS; k++) {
      c += at(k * period);
      o += at((k - 0.5) * period);                      // half-way between the beats
    }
    comb.push(c / BPM_BEATS);
    off.push(o / BPM_BEATS);
  }
  let best = 0, bestScore = -1.0;
  for (let i = 0; i < bpms.length; i++) {
    const score = comb[i] * Math.exp(-0.5 * (Math.log2(bpms[i] / BPM_PRIOR_CENTRE) / BPM_PRIOR_OCTAVES) ** 2);
    if (score > bestScore) { best = i; bestScore = score; }
  }
  // the off-beats are as strong as the beats: the real tempo is probably double
  const dbl = pyRound((2 * bpms[best] - BPM_MIN) * BPM_STEPS_PER_BPM);
  if (dbl + BPM_STEPS_PER_BPM <= steps && off[best] >= BPM_DOUBLE_RATIO * comb[best]) {
    const lo = dbl - BPM_STEPS_PER_BPM;
    best = lo;
    for (let i = lo; i <= dbl + BPM_STEPS_PER_BPM; i++) if (comb[i] > comb[best]) best = i;
  }
  const pulse = clip01((comb[best] - PULSE_NOISE) / PULSE_RANGE);
  // refine: fit the period to the (parabolic) peaks of the autocorrelation at each beat multiple
  const period = 60.0 * fr / bpms[best];
  let num = 0.0, den = 0.0;
  for (let k = 1; k <= BPM_BEATS; k++) {
    const j = pyRound(k * period);
    if (j + 3 > maxLag) break;
    let m = j - 2;
    for (let q = j - 1; q < j + 3; q++) if (acf[q] > acf[m]) m = q;
    const a = acf[m - 1], b = acf[m], c = acf[m + 1];
    const curve = a - 2.0 * b + c;
    const lag = m + (curve < 0 ? 0.5 * (a - c) / curve : 0.0);
    num += k * lag;
    den += k * k;
  }
  let bpm = bpms[best];
  if (den > 0) {
    const refined = 60.0 * fr / (num / den);
    if (Math.abs(refined - bpm) <= 0.5) bpm = refined;
  }
  return { bpm, confidence: pulse, pulse };
}

function keyOf(y, fs) {
  const nFrames = Math.floor((y.length - CHROMA_FFT) / CHROMA_HOP) + 1;
  if (nFrames < 1) return null;
  const win = hann(CHROMA_FFT);
  const sel = [], pcs = [];
  for (let k = 0; k <= CHROMA_FFT / 2; k++) {
    const f = k * (fs / CHROMA_FFT);
    if (f >= CHROMA_MIN_HZ && f <= CHROMA_MAX_HZ) {
      sel.push(k);
      pcs.push((((pyRound(12.0 * Math.log2(f / 440.0)) + 9) % 12) + 12) % 12);
    }
  }
  const fft = makeFFT(CHROMA_FFT);
  const re = new Float64Array(CHROMA_FFT), im = new Float64Array(CHROMA_FFT);
  const mag = new Float64Array(CHROMA_FFT / 2 + 1);
  const chroma = new Float64Array(12), c = new Float64Array(12);
  for (let f = 0; f < nFrames; f++) {
    const o = f * CHROMA_HOP;
    let ss = 0;
    for (let i = 0; i < CHROMA_FFT; i++) { const v = y[o + i]; ss += v * v; re[i] = v * win[i]; im[i] = 0; }
    if (Math.sqrt(ss / CHROMA_FFT) < CHROMA_SILENCE_RMS) continue;
    fft(re, im);
    for (let k = 0; k <= CHROMA_FFT / 2; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    c.fill(0);
    for (let i = 0; i < sel.length; i++) {
      const k = sel[i];
      if (mag[k] > mag[k - 1] && mag[k] >= mag[k + 1]) c[pcs[i]] += mag[k];
    }
    let top = 0;
    for (const v of c) top = Math.max(top, v);
    if (top > 0) for (let p = 0; p < 12; p++) chroma[p] += c[p] / top;
  }
  let cmax = 0;
  for (const v of chroma) cmax = Math.max(cmax, v);
  if (cmax <= 0) return null;
  let best = null;
  for (const minor of [false, true]) {
    const prof = minor ? KEY_PROFILE_MINOR : KEY_PROFILE_MAJOR;
    for (let tonic = 0; tonic < 12; tonic++) {
      const rolled = new Float64Array(12);
      for (let i = 0; i < 12; i++) rolled[(i + tonic) % 12] = prof[i];
      const r = pearson(chroma, rolled);
      if (!best || r > best.r) best = { r, tonic, minor };
    }
  }
  return { name: `${NOTE_NAMES[best.tonic]} ${best.minor ? "minor" : "major"}`,
    camelot: camelot(best.tonic, best.minor), confidence: clip01(best.r), minor: best.minor };
}

function energyMood(out, tempo, key, shares) {
  if (out.loudness_lufs === null) return { energy: null, mood: "" };
  const loud = clip01((out.loudness_lufs + 30.0) / 22.0);
  const bright = shares ? clip01((10.0 * Math.log10(Math.max(shares[2], 1e-6)) + 25.0) / 15.0) : 0.0;
  const pace = tempo ? clip01((tempo.bpm - 70.0) / 100.0) : 0.0;
  const pulse = tempo ? tempo.pulse : 0.0;
  const arousal = 0.45 * loud + 0.2 * bright + 0.2 * pulse + 0.15 * pace;
  const mode = key ? (key.minor ? 0.0 : 1.0) : 0.5;
  const valence = 0.45 * mode + 0.3 * bright + 0.25 * pace;
  const energy = 1 + pyRound(9.0 * arousal);
  let mood;
  if (arousal >= 0.5) mood = valence >= 0.5 ? "Happy" : "Aggressive";
  else mood = valence >= 0.5 ? "Relaxed" : "Sad";
  return { energy, mood };
}
