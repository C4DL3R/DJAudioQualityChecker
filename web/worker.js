// Runs the analysis off the main thread. The page decodes the audio (decodeAudioData
// only exists there) and sends the PCM here.
import { analysePCM } from "./core.js?v=1.2.2";
import { decodeAlac, parseAlac } from "./alac.js?v=1.2.2";

const VIEW_ROWS = 512;       // spectrogram rows kept for display
const VIEW_COLS = 600;       // max spectrogram columns kept for display
const RANGE_DB = 120;

self.onmessage = ({ data }) => {
  const { id, path, meta, opts, alac } = data;
  try {
    let channels = data.channels;
    if (alac) {                     // ALAC: decoded here, since browsers can't (see alac.js)
      channels = decodeAlac(alac.bytes, parseAlac(alac.bytes), alac.segments);
      self.postMessage({ id, stage: "analysing" });
    }
    let last = 0;
    const progress = (p) => {
      if (p - last >= 0.02 || p === 1) { last = p; self.postMessage({ id, progress: p }); }
    };
    const { result, spectrogram, meanSpectrum } = analysePCM(path, channels, meta,
      { ...opts, keepSpectrogram: true, progress, stage: (stage) => self.postMessage({ id, stage }) });
    const view = spectrogram ? compactView(spectrogram, meanSpectrum, result.sample_rate) : null;
    self.postMessage({ id, result, view }, view ? [view.img.buffer, view.mean.buffer] : []);
  } catch (e) {
    self.postMessage({ id, error: String(e && e.message ? e.message : e) });
  }
};

/** Downsample the spectrogram to at most VIEW_COLS x VIEW_ROWS bytes for drawing. */
function compactView(sg, meanSpec, sampleRate) {
  const { cols, rows, data } = sg;
  const outCols = Math.max(1, Math.min(cols, VIEW_COLS));
  const outRows = Math.min(rows, VIEW_ROWS);
  const vals = [];
  for (let i = 0; i < data.length; i += 7) if (data[i] > -159) vals.push(data[i]);
  vals.sort((a, b) => a - b);
  const vmax = vals.length ? vals[Math.floor(vals.length * 0.995)] : 0;
  const vmin = vmax - RANGE_DB;
  const img = new Uint8Array(outCols * outRows);
  for (let oc = 0; oc < outCols; oc++) {
    const c0 = Math.floor(oc * cols / outCols), c1 = Math.max(c0 + 1, Math.floor((oc + 1) * cols / outCols));
    for (let orow = 0; orow < outRows; orow++) {
      const r0 = Math.floor(orow * rows / outRows), r1 = Math.max(r0 + 1, Math.floor((orow + 1) * rows / outRows));
      let s = 0, n = 0;
      for (let c = c0; c < c1; c++) for (let r = r0; r < r1; r++) { s += data[c * rows + r]; n++; }
      const v = (s / n - vmin) / RANGE_DB;
      img[oc * outRows + orow] = Math.max(0, Math.min(255, Math.round(v * 255)));
    }
  }
  const mean = new Float32Array(outRows);
  if (meanSpec) {
    const nb = meanSpec.length - 1;     // drop the Nyquist bin
    for (let orow = 0; orow < outRows; orow++) {
      const a = Math.floor(orow * nb / outRows), b = Math.max(a + 1, Math.floor((orow + 1) * nb / outRows));
      let s = 0;
      for (let i = a; i < b; i++) s += meanSpec[i];
      mean[orow] = s / (b - a);
    }
  }
  return { img, cols: outCols, rows: outRows, mean, vmin, vmax,
    seconds: cols * 0.5, topHz: rows * 4 * sampleRate / 8192 };
}
