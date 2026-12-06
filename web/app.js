// Audio Quality Checker - page logic. Everything stays in the browser.
import { DEFAULT_MIN_CUTOFF_HZ, VERSION, fmtPy, toCSV } from "./core.js";
import { AUDIO_EXTENSIONS, declaredKbps, decodePCM, extOf, probe } from "./probe.js";

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const HISTORY_KEY = "aqc-history-v1";
const HISTORY_MAX = 5000;
const VIEW_CACHE = 150;              // spectrograms kept in memory (most recent)
const kHz = (hz) => `${fmtPy(hz / 1000, 1)} kHz`;
const VERDICT_ORDER = ["FAIL", "BORDERLINE", "INCONCLUSIVE", "ERROR", "PASS"];

const items = [];                    // {id, file, path, state, result, view, progress}
let nextId = 1, running = false, stopRequested = false, selected = null;
let sortKey = null, sortDir = 1;
let worker = null;

// ---------------------------------------------------------------- GitHub links
// https://<user>.github.io/<repo>/ -> https://github.com/<user>/<repo>
const ghOwner = location.hostname.endsWith(".github.io") ? location.hostname.split(".")[0] : null;
const ghRepo = ghOwner && (location.pathname.split("/")[1] || location.hostname);
const gh = ghOwner ? `https://github.com/${ghOwner}/${ghRepo}` : null;
if (gh) { $("#repo").href = gh; $("#ver").href = `${gh}/releases`; }
$("#ver").textContent = `v${VERSION}`;

// ------------------------------------------------------------------ adding files
function addFiles(list) {
  let added = 0;
  const known = new Set(items.map((i) => i.path + "|" + i.file.size));
  for (const { file, path } of list) {
    if (!AUDIO_EXTENSIONS.has(extOf(file.name))) continue;
    const key = path + "|" + file.size;
    if (known.has(key)) continue;
    known.add(key);
    items.push({ id: nextId++, file, path, state: "queued", result: null, view: null, progress: 0 });
    added++;
  }
  render();
  if (added) run();
  else if (list.length) flash("No new audio files in that selection.");
}

async function entriesToFiles(entries) {
  const out = [];
  const readAll = (reader) => new Promise((res, rej) => {
    const all = [];
    const next = () => reader.readEntries((batch) => (batch.length ? (all.push(...batch), next()) : res(all)), rej);
    next();
  });
  const walk = async (entry) => {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ file, path: entry.fullPath.replace(/^\//, "") });
    } else if (entry.isDirectory) {
      for (const e of await readAll(entry.createReader())) await walk(e);
    }
  };
  for (const e of entries) await walk(e);
  return out;
}

const drop = $("#drop");
drop.addEventListener("click", (e) => { if (!e.target.closest("button")) $("#pick").click(); });
drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("#pick").click(); } });
$("#pickFolderBtn").addEventListener("click", (e) => { e.stopPropagation(); $("#pickFolder").click(); });
$("#pick").addEventListener("change", (e) => { addFiles([...e.target.files].map((f) => ({ file: f, path: f.name }))); e.target.value = ""; });
$("#pickFolder").addEventListener("change", (e) => {
  addFiles([...e.target.files].map((f) => ({ file: f, path: f.webkitRelativePath || f.name })));
  e.target.value = "";
});
for (const t of ["dragenter", "dragover"]) addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); });
for (const t of ["dragleave", "drop"]) addEventListener(t, (e) => { e.preventDefault(); if (t === "drop" || e.target === document.documentElement) drop.classList.remove("over"); });
addEventListener("drop", async (e) => {
  drop.classList.remove("over");
  const its = [...(e.dataTransfer.items || [])];
  const entries = its.map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (entries.length) addFiles(await entriesToFiles(entries));
  else addFiles([...e.dataTransfer.files].map((f) => ({ file: f, path: f.name })));
});

// ------------------------------------------------------------------ analysis
function getWorker() {
  if (!worker) worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  return worker;
}

function minCutoff() {
  const v = parseFloat(String($("#cutoff").value).replace(",", "."));
  return Number.isFinite(v) && v > 10 && v < 30 ? v * 1000 : DEFAULT_MIN_CUTOFF_HZ;
}

async function decode(file, info) {
  const buf = await file.arrayBuffer();
  const u8 = new Uint8Array(buf);
  const pinfo = probe(u8);
  Object.assign(info, pinfo);
  const notes = [];
  if (pinfo.pcm) {
    return { channels: decodePCM(u8, pinfo.pcm), sampleRate: pinfo.sampleRate, fileSize: u8.length, notes };
  }
  const Ctx = self.OfflineAudioContext || self.webkitOfflineAudioContext;
  let rate = pinfo.decodeRate;
  let ctx;
  try {
    ctx = new Ctx(1, 1, rate || 48000);
  } catch {
    ctx = new Ctx(1, 1, 48000);
    rate = 0;
  }
  if (!rate) notes.push(`Native sample rate unknown or unsupported here: the browser resampled to ${ctx.sampleRate} Hz before analysis`);
  let ab;
  try {
    ab = await ctx.decodeAudioData(buf.slice(0));
  } catch {
    throw new Error(`this browser can't decode ${pinfo.codec !== "unknown" ? pinfo.codec : extOf(file.name)} files (another browser may; the desktop version reads every format)`);
  }
  const channels = [];
  for (let c = 0; c < ab.numberOfChannels; c++) channels.push(new Float32Array(ab.getChannelData(c)));
  return { channels, sampleRate: ab.sampleRate, fileSize: u8.length, notes };
}

function analyse(item, channels, meta) {
  return new Promise((resolve) => {
    const w = getWorker();
    const onMsg = ({ data }) => {
      if (data.id !== item.id) return;
      if (data.progress !== undefined && !data.result && !data.error) {
        item.progress = 0.3 + 0.7 * data.progress;
        updateRow(item);
        return;
      }
      w.removeEventListener("message", onMsg);
      resolve(data);
    };
    w.addEventListener("message", onMsg);
    w.postMessage({ id: item.id, path: item.path, channels, meta,
      opts: { minCutoff: minCutoff(), maxSeconds: $("#quick").checked ? 90 : null } },
    channels.map((c) => c.buffer));
  });
}

async function run() {
  if (running) return;
  running = true; stopRequested = false;
  $("#stop").hidden = false;
  try {
    for (;;) {
      const item = items.find((i) => i.state === "queued");
      if (!item || stopRequested) break;
      item.state = "working"; item.progress = 0.05;
      updateRow(item);
      status();
      let result, view = null;
      try {
        const info = {};
        const dec = await decode(item.file, info);
        item.progress = 0.3; updateRow(item);
        const duration = dec.channels[0].length / dec.sampleRate;
        const meta = {
          codec: info.codec, container: info.container, sampleRate: dec.sampleRate,
          channels: info.channels || dec.channels.length, bitsPerSample: info.bitsPerSample,
          declaredBitrateKbps: declaredKbps(info, dec.fileSize, duration), duration,
        };
        const out = await analyse(item, dec.channels, meta);
        if (out.error) throw new Error(out.error);
        result = out.result; view = out.view;
        result.notes.push(...dec.notes);
      } catch (e) {
        result = errorResult(item, e);
      }
      item.result = result; item.view = view; item.state = "done";
      trimViews();
      addHistory(result);
      updateRow(item);
      if (selected === item.id) select(item.id);
      status();
    }
  } finally {
    running = false;
    $("#stop").hidden = true;
    for (const i of items) if (i.state === "working") i.state = "queued";
    status();
    render();
  }
}

function errorResult(item, e) {
  return { path: item.path, verdict: "ERROR", classification: "", quality_label: "", estimated_bitrate: "",
    equivalent_mp3_kbps: null, cutoff_hz: null, encoder_signature: false, confidence: 0, is_fake: false,
    summary: `Could not analyse: ${e.message || e}`, notes: [], codec: "", container: "", sample_rate: 0,
    channels: 0, bits_per_sample: null, declared_bitrate_kbps: null, duration_s: 0, analysed_s: 0,
    slice_cutoffs_hz: [], cliff_drop_db: null, floor_depth_db: null, high_freq_energy: "", detection: "",
    error: String(e.message || e), checked_at: new Date().toISOString().slice(0, 19) };
}

function trimViews() {
  const withView = items.filter((i) => i.view);
  for (let k = 0; k < withView.length - VIEW_CACHE; k++) withView[k].view = null;
}

$("#stop").addEventListener("click", () => { stopRequested = true; flash("Stopping after the current file…"); });
$("#clear").addEventListener("click", () => {
  if (running) { stopRequested = true; }
  items.length = 0; selected = null;
  render(); showDetail(null); status();
});
$("#reanalyse").addEventListener("click", () => {
  for (const i of items) { i.state = "queued"; i.result = null; i.view = null; }
  render(); run();
});
$("#export").addEventListener("click", () => {
  const rs = sortedItems().filter((i) => i.result).map((i) => i.result);
  if (!rs.length) return flash("Nothing analysed yet.");
  download(toCSV(rs), "audio_quality_report.csv");
});

function download(text, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ table
const COLS = [
  ["verdict", "Verdict"], ["path", "File"], ["quality_label", "Quality"], ["estimated_bitrate", "Estimated source"],
  ["cutoff_hz", "Cut-off"], ["equivalent_mp3_kbps", "≈ MP3"], ["confidence", "Conf."], ["format", "Format"],
];

function sortedItems() {
  if (!sortKey) return items;
  const val = (i) => {
    const r = i.result;
    if (sortKey === "path") return i.path.toLowerCase();
    if (!r) return sortKey === "verdict" ? 99 : null;
    if (sortKey === "verdict") return VERDICT_ORDER.indexOf(r.verdict);
    if (sortKey === "format") return r.codec;
    return r[sortKey];
  };
  return [...items].sort((a, b) => {
    const x = val(a), y = val(b);
    if (x === y) return 0;
    if (x === null || x === undefined) return 1;
    if (y === null || y === undefined) return -1;
    return (x < y ? -1 : 1) * sortDir;
  });
}

function rowHTML(item) {
  const r = item.result;
  if (!r) {
    const label = item.state === "working" ? "analysing" : "queued";
    return `<td><span class="pill wait">${label}</span></td><td class="file" title="${esc(item.path)}">${esc(item.path)}</td>
      <td colspan="6"><div class="prog"><i style="width:${(item.progress * 100).toFixed(0)}%"></i></div></td>`;
  }
  if (r.verdict === "ERROR") {
    return `<td><span class="pill ERROR">ERROR</span></td><td class="file" title="${esc(item.path)}">${esc(item.path)}</td>
      <td colspan="6" class="dim">${esc(r.error)}</td>`;
  }
  const fmt = r.codec ? `${r.codec} · ${(r.sample_rate / 1000).toFixed(r.sample_rate % 1000 ? 1 : 0)} kHz${r.declared_bitrate_kbps ? ` · ${Math.round(r.declared_bitrate_kbps)}k` : ""}` : "";
  const flag = r.is_fake ? `<span class="flag">FAKE</span>` : r.classification === "lossless-upsampled" ? `<span class="flag soft">UPSAMPLED</span>` : "";
  return `<td><span class="pill ${r.verdict}">${r.verdict}</span></td>
    <td class="file" title="${esc(item.path)}">${esc(item.path)} ${flag}</td>
    <td>${esc(r.quality_label)}</td><td class="dim">${esc(r.estimated_bitrate)}</td>
    <td class="num">${r.cutoff_hz ? kHz(r.cutoff_hz) : ""}</td>
    <td class="num">${r.equivalent_mp3_kbps ? r.equivalent_mp3_kbps + "k" : ""}</td>
    <td class="num">${r.verdict !== "ERROR" ? Math.round(r.confidence * 100) + "%" : ""}</td>
    <td class="dim fmt">${esc(fmt)}</td>`;
}

function render() {
  const has = items.length > 0;
  $("#results").hidden = !has;
  $("#toolbar").hidden = !has;
  document.body.classList.toggle("has-items", has);
  const head = COLS.map(([k, t]) => `<th data-k="${k}" class="${sortKey === k ? (sortDir > 0 ? "asc" : "desc") : ""}">${t}</th>`).join("");
  $("#results thead").innerHTML = `<tr>${head}</tr>`;
  $("#results tbody").innerHTML = sortedItems().map((i) =>
    `<tr data-id="${i.id}" class="${i.id === selected ? "sel" : ""}">${rowHTML(i)}</tr>`).join("");
  placeDetail();
  status();
}

/** Show the detail panel in a row right under the selected file. */
function placeDetail() {
  const box = $("#detail");
  document.querySelector("#results tr.detailrow")?.remove();
  const tr = selected !== null && document.querySelector(`#results tbody tr[data-id="${selected}"]`);
  if (!tr || box.hidden) { $("#detailHome").append(box); return; }
  const row = document.createElement("tr");
  row.className = "detailrow";
  row.innerHTML = `<td colspan="${COLS.length}"></td>`;
  row.firstChild.append(box);
  tr.after(row);
}

function updateRow(item) {
  const tr = document.querySelector(`#results tr[data-id="${item.id}"]`);
  if (tr) tr.innerHTML = rowHTML(item);   // the detail row is a separate <tr>, untouched
  else render();
}

$("#results thead").addEventListener("click", (e) => {
  const th = e.target.closest("th");
  if (!th) return;
  if (sortKey === th.dataset.k) sortDir = -sortDir; else { sortKey = th.dataset.k; sortDir = 1; }
  render();
});
$("#results tbody").addEventListener("click", (e) => {
  const tr = e.target.closest("tr");
  if (!tr || tr.classList.contains("detailrow")) return;
  const id = Number(tr.dataset.id);
  if (id === selected && !$("#detail").hidden) { selected = null; showDetail(null); tr.classList.remove("sel"); placeDetail(); return; }
  select(id);
});
addEventListener("keydown", (e) => {
  if (!["ArrowDown", "ArrowUp"].includes(e.key) || selected === null || e.target.closest("input")) return;
  const list = sortedItems(), i = list.findIndex((x) => x.id === selected);
  const n = list[i + (e.key === "ArrowDown" ? 1 : -1)];
  if (n) { e.preventDefault(); select(n.id); document.querySelector(`#results tr[data-id="${n.id}"]`)?.scrollIntoView({ block: "nearest" }); }
});

function select(id) {
  selected = id;
  for (const tr of document.querySelectorAll("#results tbody tr")) tr.classList.toggle("sel", Number(tr.dataset.id) === id);
  showDetail(items.find((i) => i.id === id) || null);
  placeDetail();
  const it = items.find((i) => i.id === id);
  if (it?.view) drawSpectrogram($("#spec"), it.view, it.result);   // width may have changed
}

function status() {
  const done = items.filter((i) => i.result);
  const c = {};
  for (const i of done) c[i.result.verdict] = (c[i.result.verdict] || 0) + 1;
  const fakes = done.filter((i) => i.result.is_fake).length;
  const left = items.length - done.length;
  $("#counts").innerHTML = ["PASS", "BORDERLINE", "FAIL", "INCONCLUSIVE", "ERROR"]
    .filter((k) => c[k]).map((k) => `<span class="pill ${k}">${c[k]} ${k}</span>`).join(" ")
    + (fakes ? ` <span class="flag">${fakes} FAKE</span>` : "")
    + (left ? ` <span class="dim">${running ? "analysing" : "queued"}: ${left}</span>` : "");
}

let flashTimer;
function flash(msg) {
  const el = $("#flash");
  el.textContent = msg; el.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

// ------------------------------------------------------------------ detail
function showDetail(item) {
  const box = $("#detail");
  if (!item || !item.result) { box.hidden = true; return; }
  box.hidden = false;
  const r = item.result;
  const rows = r.verdict === "ERROR" ? [] : [
    ["Usable frequency range", r.cutoff_hz ? `up to ${kHz(r.cutoff_hz)}` : "–"],
    ["Estimated source", r.estimated_bitrate],
    ["≈ MP3 equivalent", r.equivalent_mp3_kbps ? `${r.equivalent_mp3_kbps} kbps` : "–"],
    ["Confidence", `${Math.round(r.confidence * 100)}%`],
    ["Encoder signature", r.encoder_signature ? `yes – ${r.detection}` : `no${r.detection ? ` (${r.detection})` : ""}`],
    ["High-frequency energy", r.high_freq_energy],
    ["Cliff / floor depth", `${r.cliff_drop_db} dB / ${r.floor_depth_db} dB`],
    ["Cut-off per slice", `${r.slice_cutoffs_hz.map((c) => fmtPy(c / 1000, 1)).join(", ")} kHz`],
    ["Format", `${r.codec} (${r.container}), ${r.sample_rate} Hz, ${r.channels} ch${r.bits_per_sample ? `, ${r.bits_per_sample}-bit` : ""}`],
    ["Declared bitrate", r.declared_bitrate_kbps ? `${Math.round(r.declared_bitrate_kbps)} kbps` : "–"],
    ["Analysed", `${Math.round(r.analysed_s)} of ${Math.round(r.duration_s)} s`],
  ];
  $("#dVerdict").className = `big ${r.verdict}`;
  $("#dVerdict").textContent = r.verdict;
  $("#dLabel").textContent = r.quality_label || "";
  $("#dName").textContent = item.path;
  $("#dSummary").textContent = r.summary;
  $("#dNotes").innerHTML = r.notes.map((n) => `<li class="${n.startsWith("FAKE") ? "fake" : ""}">${esc(n)}</li>`).join("");
  $("#dInfo").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
  const canvas = $("#spec");
  canvas.hidden = !item.view;
  $("#noview").hidden = !!item.view || r.verdict === "ERROR";
  if (item.view) drawSpectrogram(canvas, item.view, r);
}

$("#detail").addEventListener("click", (e) => {
  if (e.target.id !== "noviewBtn") return;
  const item = items.find((i) => i.id === selected);
  if (item) { item.state = "queued"; item.result = null; render(); run(); }
});

// ------------------------------------------------------------------ spectrogram
const MAGMA = (() => {
  const stops = [[0, 0, 4], [28, 16, 68], [79, 18, 123], [129, 37, 129], [181, 54, 122],
    [229, 80, 100], [251, 135, 97], [254, 194, 135], [252, 253, 191]];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const x = i / 255 * (stops.length - 1), k = Math.min(stops.length - 2, Math.floor(x)), f = x - k;
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = stops[k][c] + (stops[k + 1][c] - stops[k][c]) * f;
  }
  return lut;
})();
const VERDICT_COLOR = { PASS: "#3ecf8e", BORDERLINE: "#f5c542", FAIL: "#ff5a1f", INCONCLUSIVE: "#5aa9ff", ERROR: "#b07cff" };
const MARKERS = [[16750, "128k"], [18850, "192k"], [19550, "256k"], [20250, "320k"]];

function drawSpectrogram(canvas, v, r) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const padL = 44, padB = 26, padT = 8, gap = 14;
  const sideW = Math.max(120, Math.round(W * 0.2));
  const sw = W - padL - sideW - gap - 8, sh = H - padT - padB;
  const topHz = v.topHz;
  const yOf = (hz) => padT + sh - (hz / topHz) * sh;

  // image
  const img = new ImageData(v.cols, v.rows);
  for (let c = 0; c < v.cols; c++) {
    for (let row = 0; row < v.rows; row++) {
      const val = v.img[c * v.rows + row], p = ((v.rows - 1 - row) * v.cols + c) * 4;
      img.data[p] = MAGMA[val * 3]; img.data[p + 1] = MAGMA[val * 3 + 1]; img.data[p + 2] = MAGMA[val * 3 + 2]; img.data[p + 3] = 255;
    }
  }
  const off = new OffscreenCanvas(v.cols, v.rows);
  off.getContext("2d").putImageData(img, 0, 0);
  g.imageSmoothingEnabled = true;
  g.drawImage(off, padL, padT, sw, sh);

  // axes
  g.font = "11px ui-sans-serif, system-ui, sans-serif";
  g.fillStyle = "#8a8780"; g.strokeStyle = "#2a2b2f"; g.lineWidth = 1;
  const kStep = topHz > 30000 ? 8 : topHz > 15000 ? 4 : 2;
  for (let k = 0; k * 1000 <= topHz; k += kStep) {
    const y = yOf(k * 1000);
    g.fillText(`${k}k`, 8, y + 4);
    g.beginPath(); g.moveTo(padL + sw + gap, y + 0.5); g.lineTo(W - 8, y + 0.5); g.stroke();
  }
  const secs = v.seconds, tStep = [5, 10, 15, 30, 60, 120, 300, 600].find((s) => secs / s <= 8) || 1200;
  for (let t = 0; t <= secs; t += tStep) {
    const x = padL + t / secs * sw;
    g.fillText(t >= 60 ? `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}` : `${t}s`, x - 8, H - 8);
  }

  // mean spectrum
  const sx0 = padL + sw + gap, sx1 = W - 8;
  const lo = v.vmin - 20, hi = v.vmax + 5;
  const xOf = (db) => sx0 + Math.max(0, Math.min(1, (db - lo) / (hi - lo))) * (sx1 - sx0);
  g.strokeStyle = "#e8e6e1"; g.lineWidth = 1.2; g.beginPath();
  for (let row = 0; row < v.rows; row++) {
    const y = yOf((row + 0.5) / v.rows * topHz), x = xOf(v.mean[row]);
    row ? g.lineTo(x, y) : g.moveTo(x, y);
  }
  g.stroke();
  // bitrate markers
  g.setLineDash([2, 3]); g.strokeStyle = "#55555a"; g.fillStyle = "#77767a";
  let lastLabelY = Infinity;
  for (const [hz, label] of MARKERS) {
    if (hz > topHz) continue;
    const y = yOf(hz);
    g.beginPath(); g.moveTo(sx0, y + 0.5); g.lineTo(sx1, y + 0.5); g.stroke();
    if (lastLabelY - y >= 12) { g.fillText(label, sx1 - 30, y - 3); lastLabelY = y; }
  }
  g.setLineDash([]);
  // detected cut-off
  if (r.cutoff_hz && r.cutoff_hz < topHz) {
    const y = yOf(r.cutoff_hz);
    g.strokeStyle = VERDICT_COLOR[r.verdict] || "#fff"; g.lineWidth = 1.5; g.setLineDash([6, 4]);
    g.beginPath(); g.moveTo(padL, y); g.lineTo(sx1, y); g.stroke(); g.setLineDash([]);
    g.fillStyle = g.strokeStyle;
    g.fillText(kHz(r.cutoff_hz), padL + 6, y - 5);
  }
  canvas._geom = { padL, padT, sw, sh, topHz, secs, v };
}

$("#spec").addEventListener("mousemove", (e) => {
  const c = e.currentTarget, G = c._geom;
  if (!G) return;
  const rect = c.getBoundingClientRect(), x = e.clientX - rect.left, y = e.clientY - rect.top;
  if (x < G.padL || x > G.padL + G.sw || y < G.padT || y > G.padT + G.sh) { $("#readout").textContent = ""; return; }
  const t = (x - G.padL) / G.sw * G.secs, hz = (1 - (y - G.padT) / G.sh) * G.topHz;
  const col = Math.min(G.v.cols - 1, Math.floor((x - G.padL) / G.sw * G.v.cols));
  const row = Math.min(G.v.rows - 1, Math.floor(hz / G.topHz * G.v.rows));
  const db = G.v.vmin + G.v.img[col * G.v.rows + row] / 255 * 120;
  $("#readout").textContent = `${t.toFixed(1)} s · ${(hz / 1000).toFixed(2)} kHz · ${db.toFixed(0)} dB`;
});
addEventListener("resize", () => { const it = items.find((i) => i.id === selected); if (it?.view) drawSpectrogram($("#spec"), it.view, it.result); });

// ------------------------------------------------------------------ history
function loadHistory() {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]"); } catch { return []; }
}
function addHistory(r) {
  try {
    const h = loadHistory();
    h.push(r);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(-HISTORY_MAX)));
  } catch { /* storage full or disabled */ }
  renderHistory();
}
function renderHistory() {
  const h = loadHistory();
  $("#hCount").textContent = h.length;
  if (!$("#history").open) return;
  $("#hTable tbody").innerHTML = h.slice().reverse().slice(0, 500).map((r) => `<tr>
    <td class="dim">${esc(r.checked_at.replace("T", " "))}</td><td><span class="pill ${r.verdict}">${r.verdict}</span></td>
    <td class="num">${r.cutoff_hz ? kHz(r.cutoff_hz) : ""}</td>
    <td>${esc(r.quality_label)}${r.is_fake ? ' <span class="flag">FAKE</span>' : ""}</td><td class="file">${esc(r.path)}</td></tr>`).join("");
}
$("#history").addEventListener("toggle", renderHistory);
$("#hExport").addEventListener("click", () => {
  const h = loadHistory();
  if (h.length) download(toCSV(h), "audio_quality_history.csv"); else flash("History is empty.");
});
$("#hClear").addEventListener("click", () => {
  if (confirm("Delete the whole check history stored in this browser?")) { localStorage.removeItem(HISTORY_KEY); renderHistory(); }
});
renderHistory();
