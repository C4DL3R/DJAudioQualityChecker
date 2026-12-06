// Audio Quality Checker - page logic. Everything stays in the browser.
import { DEFAULT_MIN_CUTOFF_HZ, LOSSLESS_CHECK_LABELS, VERSION, fmtPy, toCSV } from "./core.js?v=1.2.2";
import { explainHTML } from "./explain.js?v=1.2.2";
import { camelotCompatible, camelotOrder, fmtBpm, shortKey, trackHTML } from "./trackinfo.js?v=1.2.2";
import { parseAlac } from "./alac.js?v=1.2.2";
import { AUDIO_EXTENSIONS, declaredKbps, decodePCM, decodePCMSegments, extOf, planSegments, probe, sampleFile } from "./probe.js?v=1.2.2";

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const kHz = (hz) => `${fmtPy(hz / 1000, 1)} kHz`;

const HISTORY_KEY = "aqc-history-v1";
const HISTORY_MAX = 5000;
const VIEW_CACHE = 150;
const DECODE_TIMEOUT_MS = 180000;     // give up on a file the browser can't decode in 3 min
const WORKER_TIMEOUT_MS = 120000;     // a worker that sends nothing for 2 min has crashed (out of memory)
const STAGE_TEXT = { decoding: "decoding", analysing: "analysing", features: "track info" };              // spectrograms kept in memory (most recent)
const LONG_SECONDS = 20 * 60;        // longer files are sampled instead of decoded whole
const LONG_SEGMENTS = [8, 60];       // ... 8 x 60 s spread over the track
const QUICK_SEGMENTS = [3, 30];      // Quick mode: 3 x 30 s
const MAX_FULL_DECODE_SECONDS = 35 * 60;   // formats that can't be sampled (MP4/M4A, WebM)
const VERDICT_ORDER = ["FAIL", "BORDERLINE", "INCONCLUSIVE", "ERROR", "PASS"];
const ISSUE_CHECKS = new Set(["lossy-source", "likely-lossy-source", "upsampled", "padded-bit-depth"]);
const LOSSLESS_BADGE = {
  "likely-lossy-source": ["LOSSY SOURCE?", "warn"], "upsampled": ["UPSAMPLED", "soft"], "padded-bit-depth": ["PADDED", "soft"],
};

// parallel jobs: decoding + analysis of several files at once, limited by CPU and memory
const JOBS = Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 2) / 2),
  navigator.deviceMemory ? Math.floor(navigator.deviceMemory / 2) : 4));

const items = [];                    // {id, file, path, name, dir, state, result, view, progress}
let nextId = 1, running = false, stopRequested = false, selected = null;
let sortKey = null, sortDir = 1, filter = "all", search = "", harmonic = null;
const TRACK_INFO_KEY = "aqc-trackinfo";
$("#trackInfo").checked = localStorage.getItem(TRACK_INFO_KEY) !== "0";
$("#trackInfo").addEventListener("change", (e) => localStorage.setItem(TRACK_INFO_KEY, e.target.checked ? "1" : "0"));
let batch = { start: 0, done: 0 };
const workers = [];

// ---------------------------------------------------------------- GitHub links
// https://<user>.github.io/<repo>/ -> https://github.com/<user>/<repo>
const ghOwner = location.hostname.endsWith(".github.io") ? location.hostname.split(".")[0] : null;
const ghRepo = ghOwner && (location.pathname.split("/")[1] || location.hostname);
const gh = ghOwner ? `https://github.com/${ghOwner}/${ghRepo}` : null;
if (gh) { $("#repo").href = gh; $("#ver").href = `${gh}/releases`; }
$("#ver").textContent = `v${VERSION}`;

// ------------------------------------------------------------------ adding files
function addFiles(list) {
  let added = 0, skipped = 0, dupes = 0;
  const known = new Set(items.map((i) => i.path + "|" + i.file.size));
  for (const { file, path } of list) {
    if (!AUDIO_EXTENSIONS.has(extOf(file.name))) { skipped++; continue; }
    const key = path + "|" + file.size;
    if (known.has(key)) { dupes++; continue; }
    known.add(key);
    const cut = path.lastIndexOf("/");
    items.push({ id: nextId++, file, path, name: path.slice(cut + 1), dir: cut > 0 ? path.slice(0, cut) : "",
      state: "queued", result: null, view: null, progress: 0 });
    added++;
  }
  const parts = [];
  if (added) parts.push(`${added.toLocaleString()} audio file${added > 1 ? "s" : ""} added`);
  if (skipped) parts.push(`${skipped.toLocaleString()} other file${skipped > 1 ? "s" : ""} skipped`);
  if (dupes) parts.push(`${dupes} already in the list`);
  if (parts.length) flash(parts.join(" · "));
  render();
  if (added) run();
}

async function entriesToFiles(entries) {
  const out = [];
  const readAll = (reader) => new Promise((res, rej) => {
    const all = [];
    const next = () => reader.readEntries((b) => (b.length ? (all.push(...b), next()) : res(all)), rej);
    next();
  });
  const walk = async (entry) => {
    if (entry.isFile) {
      if (!AUDIO_EXTENSIONS.has(extOf(entry.name))) { out.push({ file: { name: entry.name, size: 0 }, path: entry.fullPath }); return; }
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ file, path: entry.fullPath.replace(/^\//, "") });
    } else if (entry.isDirectory) {
      for (const e of await readAll(entry.createReader())) await walk(e);
    }
  };
  flash("Reading folder…");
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
addEventListener("dragleave", (e) => { if (!e.relatedTarget) drop.classList.remove("over"); });
addEventListener("drop", async (e) => {
  e.preventDefault();
  drop.classList.remove("over");
  const entries = [...(e.dataTransfer.items || [])].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (entries.length) addFiles(await entriesToFiles(entries));
  else addFiles([...e.dataTransfer.files].map((f) => ({ file: f, path: f.name })));
});

// ------------------------------------------------------------------ decoding
function minCutoff() {
  const v = parseFloat(String($("#cutoff").value).replace(",", "."));
  return Number.isFinite(v) && v > 10 && v < 30 ? v * 1000 : DEFAULT_MIN_CUTOFF_HZ;
}

function withTimeout(promise, ms) {
  let t;
  const timer = new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error("timeout"), { timeout: true })), ms); });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}

async function decodeWithBrowser(bytes, rate, label) {
  const Ctx = self.OfflineAudioContext || self.webkitOfflineAudioContext;
  let ctx;
  try { ctx = new Ctx(1, 1, rate || 48000); } catch { ctx = new Ctx(1, 1, 48000); rate = 0; }
  let ab;
  try {
    ab = await withTimeout(ctx.decodeAudioData(bytes), DECODE_TIMEOUT_MS);
  } catch (e) {
    if (e && e.timeout) throw new Error(`the browser stopped responding while decoding this ${label} file`);
    throw new Error(`this browser can't decode ${label} files (another browser may; the desktop version reads every format)`);
  }
  const channels = [];
  for (let c = 0; c < ab.numberOfChannels; c++) channels.push(new Float32Array(ab.getChannelData(c)));
  return { channels, sampleRate: ab.sampleRate, resampled: !rate };
}

/** Read, probe and decode one file. Long files (and Quick mode) are sampled. */
async function decode(file, quick) {
  const buf = await file.arrayBuffer();
  const u8 = new Uint8Array(buf);
  const info = probe(u8);
  const label = info.codec !== "unknown" ? info.codec : extOf(file.name);
  const dur = info.durationEst || 0;
  const notes = [];
  let segments = quick ? planSegments(dur, ...QUICK_SEGMENTS) : dur > LONG_SECONDS ? planSegments(dur, ...LONG_SEGMENTS) : null;
  let channels, sampleRate, maxSeconds = null;

  let alac = null;
  if (info.codec === "alac") {
    const cfg = parseAlac(u8);                        // decoded in the worker (alac.js)
    if (!cfg) throw new Error("no ALAC audio track found in this file");
    sampleRate = cfg.sampleRate;
    alac = { bytes: u8, segments, seconds: cfg.packets * cfg.frameLength / cfg.sampleRate };
  } else if (info.pcm) {
    sampleRate = info.sampleRate;
    channels = segments ? decodePCMSegments(u8, info.pcm, sampleRate, segments) : decodePCM(u8, info.pcm);
  } else {
    let bytes = segments ? sampleFile(u8, info, segments) : null;
    if (segments && !bytes) {                         // MP4/M4A etc. can't be cut: decode whole
      if (dur > MAX_FULL_DECODE_SECONDS) {
        throw new Error(`${Math.round(dur / 60)} min ${label} file is too long to decode in the browser - use the desktop version`);
      }
      segments = null;
      if (quick) maxSeconds = 90;
    }
    const d = await decodeWithBrowser(bytes ? bytes.buffer : buf.slice(0), info.decodeRate, label);
    channels = d.channels; sampleRate = d.sampleRate;
    if (d.resampled) notes.push(`Native sample rate unknown or unsupported here: the browser resampled to ${sampleRate} Hz before analysis`);
  }
  if (segments) {
    const [n, len] = [segments.length, segments[0][1]];
    notes.push(quick ? `Quick mode: analysed ${n} × ${len} s spread over the track`
      : `Long file (${Math.round(dur / 60)} min): analysed ${n} × ${len} s spread over the track`);
  }
  const decodedSeconds = alac ? (dur || alac.seconds) : channels[0].length / sampleRate;
  const duration = segments || !dur ? (dur || decodedSeconds) : decodedSeconds;
  return { channels, alac, sampleRate, info, notes, duration, fileSize: u8.length, maxSeconds };
}

// ------------------------------------------------------------------ analysis
function newWorker() {
  return new Worker(new URL("./worker.js?v=1.2.2", import.meta.url), { type: "module" });
}

/** Run the analysis in lane k's worker. A worker that crashes or stops responding is replaced. */
function analyseIn(k, item, dec, meta) {
  const worker = workers[k];
  const features = $("#trackInfo").checked;
  return new Promise((resolve) => {
    let watchdog;
    const finish = (data, broken) => {
      clearTimeout(watchdog);
      worker.removeEventListener("message", onMsg);
      worker.removeEventListener("error", onErr);
      if (broken) { worker.terminate(); workers[k] = newWorker(); }
      resolve(data);
    };
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => finish({ error: "the analysis stopped responding (out of memory?)" }, true), WORKER_TIMEOUT_MS);
    };
    const onErr = (e) => { e.preventDefault?.(); finish({ error: `the analysis crashed${e.message ? ": " + e.message : ""}` }, true); };
    const onMsg = ({ data }) => {
      if (data.id !== item.id) return;
      arm();
      if (data.stage) {
        item.stage = data.stage;
        if (data.stage === "features") item.progress = 0.75;
        updateRow(item);
        return;
      }
      if (data.progress !== undefined && !data.result && !data.error) {
        item.progress = 0.3 + (features ? 0.45 : 0.7) * data.progress;
        updateRow(item);
        return;
      }
      finish(data, false);
    };
    worker.addEventListener("message", onMsg);
    worker.addEventListener("error", onErr);
    arm();
    if (!dec.alac) { item.stage = "analysing"; item.progress = 0.3; updateRow(item); }
    const transfer = dec.alac ? [dec.alac.bytes.buffer] : dec.channels.map((c) => c.buffer);
    worker.postMessage({ id: item.id, path: item.path, channels: dec.channels, alac: dec.alac, meta,
      opts: { minCutoff: minCutoff(), maxSeconds: dec.maxSeconds, features } }, transfer);
  });
}

async function processItem(item, k) {
  item.state = "working"; item.progress = 0.03; item.stage = "decoding";
  updateRow(item);
  let result, view = null;
  try {
    const dec = await decode(item.file, $("#quick").checked);
    const info = dec.info;
    const meta = {
      codec: info.codec, container: info.container, sampleRate: dec.sampleRate,
      channels: info.channels || dec.channels.length, bitsPerSample: info.bitsPerSample,
      declaredBitrateKbps: declaredKbps(info, dec.fileSize, dec.duration), duration: dec.duration,
    };
    const out = await analyseIn(k, item, dec, meta);
    if (out.error) throw new Error(out.error);
    result = out.result; view = out.view;
    result.notes.push(...dec.notes);
  } catch (e) {
    result = errorResult(item, e);
  }
  item.result = result; item.view = view; item.state = "done"; item.stage = null;
  trimViews();
  addHistory(result);
  batch.done++;
  updateRow(item);
  if (selected === item.id) select(item.id);
  scheduleStatus();
}

async function run() {
  if (running) return;
  running = true; stopRequested = false;
  batch = { start: performance.now(), done: 0 };
  $("#stop").hidden = false;
  scheduleStatus();
  const lane = async (k) => {
    if (!workers[k]) workers[k] = newWorker();
    for (;;) {
      if (stopRequested) return;
      const item = items.find((i) => i.state === "queued");
      if (!item) return;
      item.state = "working";
      try {
        await processItem(item, k);
      } catch (e) {                     // never let one file stop the whole run
        console.error(e);
        item.result = errorResult(item, e); item.state = "done"; item.stage = null;
        batch.done++; updateRow(item); scheduleStatus();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: JOBS }, (_, k) => lane(k)));
  } catch (e) {
    console.error(e);
    flash(`Checking stopped: ${e.message || e}`);
  } finally {
    running = false;
    $("#stop").hidden = true;
    for (const i of items) if (i.state === "working") i.state = "queued";
    render();
    if (!stopRequested && batch.done > 1) flash(`Done: ${batch.done.toLocaleString()} files checked`);
  }
}

function errorResult(item, e) {
  return { path: item.path, verdict: "ERROR", classification: "", quality_label: "", estimated_bitrate: "",
    equivalent_mp3_kbps: null, cutoff_hz: null, encoder_signature: false, confidence: 0, is_fake: false,
    summary: `Could not analyse: ${e.message || e}`, notes: [], codec: "", container: "", sample_rate: 0,
    channels: 0, bits_per_sample: null, declared_bitrate_kbps: null, duration_s: 0, analysed_s: 0,
    slice_cutoffs_hz: [], cliff_drop_db: null, floor_depth_db: null, high_freq_energy: "", detection: "",
    slices_agreeing: 0, slices_total: 0, pre_cliff_db: null, corr_above: null, lossless_check: "",
    effective_bits: null, bpm: null, bpm_confidence: null, key: "", camelot: "", key_confidence: null,
    energy: null, mood: "", loudness_lufs: null, true_peak_dbtp: null, plr_db: null, stereo_width_pct: null,
    phase_correlation: null, out_of_phase_pct: null, bass_pct: null, mid_pct: null, treble_pct: null,
    error: String(e.message || e), checked_at: new Date().toISOString().slice(0, 19) };
}

function trimViews() {
  const withView = items.filter((i) => i.view && i.id !== selected);
  for (let k = 0; k < withView.length - VIEW_CACHE; k++) withView[k].view = null;
}

$("#stop").addEventListener("click", () => { stopRequested = true; flash("Stopping after the files in progress…"); });
$("#clear").addEventListener("click", () => {
  stopRequested = true;
  items.length = 0; selected = null; filter = "all"; harmonic = null;
  render(); showDetail(null);
});
$("#reanalyse").addEventListener("click", () => {
  for (const i of items) if (i.state === "done") { i.state = "queued"; i.result = null; i.view = null; }
  render(); run();
});
$("#export").addEventListener("click", () => {
  const rs = visibleItems().filter((i) => i.result).map((i) => i.result);
  if (!rs.length) return flash("Nothing analysed in this list yet.");
  download(toCSV(rs), filter === "all" ? "audio_quality_report.csv" : `audio_quality_${filter.toLowerCase()}.csv`);
});
$("#copy").addEventListener("click", async () => {
  const paths = visibleItems().filter((i) => i.result).map((i) => i.path);
  if (!paths.length) return flash("Nothing analysed in this list yet.");
  try { await navigator.clipboard.writeText(paths.join("\n")); flash(`Copied ${paths.length} path${paths.length > 1 ? "s" : ""}`); }
  catch { flash("The browser blocked clipboard access."); }
});
$("#search").addEventListener("input", (e) => { search = e.target.value.trim().toLowerCase(); render(); });

function download(text, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ list
const COLS = [
  ["verdict", "Verdict"], ["path", "File"], ["quality_label", "Quality"],
  ["cutoff_hz", "Cut-off"], ["equivalent_mp3_kbps", "≈ MP3"], ["confidence", "Conf."],
  ["bpm", "BPM"], ["camelot", "Key"], ["loudness_lufs", "LUFS"], ["format", "Format"],
];

function matchesFilter(i) {
  if (search && !i.path.toLowerCase().includes(search)) return false;
  if (harmonic && !(i.result && camelotCompatible(i.result.camelot, harmonic))) return false;
  if (filter === "all") return true;
  const r = i.result;
  if (!r) return false;
  if (filter === "FAKE") return r.is_fake;
  if (filter === "LOSSLESS") return ISSUE_CHECKS.has(r.lossless_check);
  return r.verdict === filter;
}

function visibleItems() {
  const list = items.filter(matchesFilter);
  if (!sortKey) return list;
  const val = (i) => {
    const r = i.result;
    if (sortKey === "path") return i.path.toLowerCase();
    if (!r) return null;
    if (sortKey === "verdict") return VERDICT_ORDER.indexOf(r.verdict) * 10 + (r.is_fake ? 0 : 1);
    if (sortKey === "format") return r.codec;
    if (sortKey === "camelot") return camelotOrder(r.camelot);
    return r[sortKey];
  };
  return list.sort((a, b) => {
    const x = val(a), y = val(b);
    if (x === y) return a.id - b.id;
    if (x === null || x === undefined) return 1;
    if (y === null || y === undefined) return -1;
    return (x < y ? -1 : 1) * sortDir;
  });
}

function fileCell(item, badges = "") {
  return `<td class="file" title="${esc(item.path)}"><div class="fn">${esc(item.name)}${badges}</div>${item.dir ? `<div class="dir">${esc(item.dir)}</div>` : ""}</td>`;
}

function progHTML(item) {
  const pct = Math.round(item.progress * 100);
  return `<div class="stage"><div class="prog${item.stage === "decoding" || item.stage === "features" ? " busy" : ""}"><i style="width:${pct}%"></i></div>`
    + `<span>${STAGE_TEXT[item.stage] || "starting"} · ${pct}%</span></div>`;
}

function rowHTML(item) {
  const r = item.result;
  if (!r) {
    if (item.state !== "working") {
      return `<td><span class="pill wait">queued</span></td>${fileCell(item)}<td colspan="${COLS.length - 2}"></td>`;
    }
    return `<td><span class="pill wait on">checking</span></td>${fileCell(item)}
      <td colspan="${COLS.length - 2}">${progHTML(item)}</td>`;
  }
  if (r.verdict === "ERROR") {
    return `<td><span class="pill ERROR">ERROR</span></td>${fileCell(item)}<td colspan="${COLS.length - 2}" class="dim">${esc(r.error)}</td>`;
  }
  let badges = "";
  if (r.is_fake) badges += ` <span class="flag">${r.lossless_check === "lossy-source" ? "FAKE LOSSLESS" : "FAKE"}</span>`;
  const lb = LOSSLESS_BADGE[r.lossless_check];
  if (lb) badges += ` <span class="flag ${lb[1]}">${lb[0]}</span>`;
  const fmt = `${r.codec} · ${fmtPy(r.sample_rate / 1000, 1).replace(/\.0$/, "")} kHz${r.bits_per_sample && r.lossless_check ? ` · ${r.bits_per_sample}-bit` : r.declared_bitrate_kbps ? ` · ${Math.round(r.declared_bitrate_kbps)}k` : ""}`;
  return `<td><span class="pill ${r.verdict}">${r.verdict}</span></td>${fileCell(item, badges)}
    <td>${esc(r.quality_label)}</td>
    <td class="num">${r.cutoff_hz ? kHz(r.cutoff_hz) : ""}</td>
    <td class="num">${r.equivalent_mp3_kbps ? r.equivalent_mp3_kbps + "k" : ""}</td>
    <td class="num">${Math.round(r.confidence * 100)}%</td>
    <td class="num">${r.bpm !== null && r.bpm !== undefined ? fmtBpm(r.bpm) : ""}</td>
    ${r.camelot ? `<td class="key" data-camelot="${esc(r.camelot)}" title="${esc(r.key)} – click to show the tracks that mix with it"><b>${esc(r.camelot)}</b> <span class="dim">${esc(shortKey(r.key))}</span></td>` : "<td></td>"}
    <td class="num">${r.loudness_lufs !== null && r.loudness_lufs !== undefined ? fmtPy(r.loudness_lufs, 1) : ""}</td>
    <td class="dim fmt">${esc(fmt)}</td>`;
}

function render() {
  const has = items.length > 0;
  $("#results").hidden = !has;
  $("#toolbar").hidden = !has;
  document.body.classList.toggle("has-items", has);
  const head = COLS.map(([k, t]) => `<th data-k="${k}" class="${sortKey === k ? (sortDir > 0 ? "asc" : "desc") : ""}">${t}</th>`).join("");
  $("#results thead").innerHTML = `<tr>${head}</tr>`;
  const list = visibleItems();
  $("#results tbody").innerHTML = list.length
    ? list.map((i) => `<tr data-id="${i.id}" class="${i.id === selected ? "sel" : ""}">${rowHTML(i)}</tr>`).join("")
    : `<tr class="empty"><td colspan="${COLS.length}">No files match this filter.</td></tr>`;
  placeDetail();
  updateStatus();
  renderActive();
}

function updateRow(item) {
  scheduleActive();
  const tr = document.querySelector(`#results tbody tr[data-id="${item.id}"]`);
  if (tr) tr.innerHTML = rowHTML(item);
  else if (matchesFilter(item) && !document.querySelector("#results tbody tr[data-id]")) render();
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

$("#results thead").addEventListener("click", (e) => {
  const th = e.target.closest("th");
  if (!th) return;
  if (sortKey === th.dataset.k) sortDir = -sortDir; else { sortKey = th.dataset.k; sortDir = 1; }
  render();
});
$("#results tbody").addEventListener("click", (e) => {
  const keyCell = e.target.closest("td.key[data-camelot]");
  if (keyCell && !e.target.closest("#detail")) {
    harmonic = harmonic === keyCell.dataset.camelot ? null : keyCell.dataset.camelot;
    render();
    if (harmonic) flash(`Showing tracks in ${harmonic} and the keys that mix with it`);
    return;
  }
  const tr = e.target.closest("tr");
  if (!tr || !tr.dataset.id || e.target.closest("#detail")) return;
  const id = Number(tr.dataset.id);
  if (id === selected && !$("#detail").hidden) { closeDetail(); return; }
  select(id);
});
addEventListener("keydown", (e) => {
  if (e.target.closest("input")) return;
  if (e.key === "Escape" && selected !== null) { closeDetail(); return; }
  if (!["ArrowDown", "ArrowUp"].includes(e.key) || selected === null) return;
  const list = visibleItems(), i = list.findIndex((x) => x.id === selected);
  const n = list[i + (e.key === "ArrowDown" ? 1 : -1)];
  if (n) { e.preventDefault(); select(n.id); }
});

function closeDetail() {
  const id = selected;
  selected = null;
  showDetail(null);
  document.querySelector(`#results tr[data-id="${id}"]`)?.classList.remove("sel");
  placeDetail();
}

function select(id) {
  selected = id;
  for (const tr of document.querySelectorAll("#results tbody tr[data-id]")) tr.classList.toggle("sel", Number(tr.dataset.id) === id);
  const it = items.find((i) => i.id === id);
  showDetail(it || null);
  placeDetail();
  if (it?.view) drawSpectrogram($("#spec"), it.view, it.result);   // width may have changed
  document.querySelector(`#results tr[data-id="${id}"]`)?.scrollIntoView({ block: "nearest" });
}

// ------------------------------------------------------------------ "now checking" strip
// Shows the files being checked at the top, wherever they are in a long list.
let activeQueued = false;
function scheduleActive() {
  if (activeQueued) return;
  activeQueued = true;
  requestAnimationFrame(() => { activeQueued = false; renderActive(); });
}

function renderActive() {
  const box = $("#active");
  const working = items.filter((i) => i.state === "working");
  box.hidden = !working.length;
  box.innerHTML = working.map((i) => `<button class="act" data-id="${i.id}" title="${esc(i.path)} – show in the list">`
    + `<span class="fn">${esc(i.name)}</span>${progHTML(i)}</button>`).join("");
}

$("#active").addEventListener("click", (e) => {
  const b = e.target.closest(".act");
  const tr = b && document.querySelector(`#results tbody tr[data-id="${b.dataset.id}"]`);
  if (!tr) return;
  tr.scrollIntoView({ block: "center", behavior: "smooth" });
  tr.classList.add("flash"); setTimeout(() => tr.classList.remove("flash"), 1200);
});

// ------------------------------------------------------------------ status, filters
let statusQueued = false;
function scheduleStatus() {
  if (statusQueued) return;
  statusQueued = true;
  requestAnimationFrame(() => { statusQueued = false; updateStatus(); });
}

function updateStatus() {
  const done = items.filter((i) => i.result);
  const c = { all: items.length };
  for (const i of done) c[i.result.verdict] = (c[i.result.verdict] || 0) + 1;
  c.FAKE = done.filter((i) => i.result.is_fake).length;
  c.LOSSLESS = done.filter((i) => ISSUE_CHECKS.has(i.result.lossless_check)).length;
  const chips = [["all", "All"], ["FAIL", "FAIL"], ["BORDERLINE", "BORDERLINE"], ["INCONCLUSIVE", "INCONCLUSIVE"],
    ["ERROR", "ERROR"], ["PASS", "PASS"], ["FAKE", "FAKE"], ["LOSSLESS", "Lossless issues"]];
  $("#counts").innerHTML = chips.filter(([k]) => k === "all" || c[k] || filter === k).map(([k, label]) =>
    `<button class="chip ${k} ${filter === k ? "on" : ""}" data-f="${k}">${label} <b>${(c[k] || 0).toLocaleString()}</b></button>`).join("")
    + (harmonic ? `<button class="chip on harm" data-f="harm" title="Show all keys again">Mixes with ${esc(harmonic)} ✕</button>` : "");

  const total = items.length, finished = done.length;
  const prog = $("#overall");
  if (running || finished < total) {
    const el = (performance.now() - batch.start) / 1000;
    const rate = batch.done / Math.max(el, 0.001);
    const left = total - finished;
    const eta = batch.done >= 2 && rate > 0 ? left / rate : null;
    prog.hidden = false;
    prog.querySelector("i").style.width = `${total ? finished / total * 100 : 0}%`;
    $("#overallText").textContent = `${running ? "Checking" : "Paused"}: ${finished.toLocaleString()} of ${total.toLocaleString()}`
      + (running && batch.done >= 2 ? ` · ${rate >= 1 ? rate.toFixed(1) + " files/s" : (1 / rate).toFixed(1) + " s/file"}` : "")
      + (running && eta !== null ? ` · about ${fmtDuration(eta)} left` : "")
      + (running ? ` · ${JOBS} at a time` : "");
  } else {
    prog.hidden = true;
    $("#overallText").textContent = total ? `${finished.toLocaleString()} file${finished === 1 ? "" : "s"} checked` : "";
  }
}

function fmtDuration(s) {
  if (s < 60) return `${Math.max(1, Math.round(s))} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
}

$("#counts").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.f === "harm") { harmonic = null; render(); return; }
  filter = filter === b.dataset.f ? "all" : b.dataset.f;
  render();
});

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
  $("#dVerdict").className = `big ${r.verdict}`;
  $("#dVerdict").textContent = r.verdict;
  $("#dLabel").textContent = r.quality_label || "";
  $("#dName").textContent = item.path;
  $("#dExplain").innerHTML = explainHTML(r, minCutoff());
  $("#dTrack").innerHTML = trackHTML(r);
  const notes = r.notes.filter((n) => !/^(FAKE|PROBABLY NOT|PADDED)/.test(n));
  $("#dNotes").innerHTML = notes.map((n) => `<li>${esc(n)}</li>`).join("");
  const rows = r.verdict === "ERROR" ? [] : [
    ["Verdict detail", r.summary],
    ["Usable frequency range", r.cutoff_hz ? `up to ${kHz(r.cutoff_hz)}` : "–"],
    ["Estimated source", r.estimated_bitrate],
    ["≈ MP3 equivalent", r.equivalent_mp3_kbps ? `${r.equivalent_mp3_kbps} kbps` : "–"],
    ["Confidence", `${Math.round(r.confidence * 100)}%`],
    ["Lossless check", r.lossless_check ? LOSSLESS_CHECK_LABELS[r.lossless_check] : "n/a (lossy format)"],
    ["Encoder signature", r.encoder_signature ? `yes – ${r.detection}` : `no${r.detection ? ` (${r.detection})` : ""}`],
    ["Cliff / floor depth", `${r.cliff_drop_db} dB / ${r.floor_depth_db} dB`],
    ["Level below cliff", r.pre_cliff_db !== null ? `${r.pre_cliff_db} dB vs 2–8 kHz` : "–"],
    ["Slices agreeing", `${r.slices_agreeing} of ${r.slices_total}`],
    ["Cut-off per slice", `${r.slice_cutoffs_hz.map((c) => fmtPy(c / 1000, 1)).join(", ")} kHz`],
    ["Format", `${r.codec} (${r.container}), ${r.sample_rate} Hz, ${r.channels} ch${r.bits_per_sample ? `, ${r.bits_per_sample}-bit` : ""}`],
    ["Bits in use", r.effective_bits ? `${r.effective_bits} of ${r.bits_per_sample}` : "–"],
    ["Declared bitrate", r.declared_bitrate_kbps ? `${Math.round(r.declared_bitrate_kbps)} kbps` : "–"],
    ["Analysed", `${Math.round(r.analysed_s)} of ${Math.round(r.duration_s)} s`],
  ];
  if (r.bpm_confidence !== null && r.bpm_confidence !== undefined) {
    rows.push(["Tempo", r.bpm !== null ? `${fmtPy(r.bpm, 2)} BPM (beat clarity ${Math.round(r.bpm_confidence * 100)}%)` : `none (beat clarity ${Math.round(r.bpm_confidence * 100)}%)`]);
  }
  if (r.key_confidence !== null && r.key_confidence !== undefined) {
    rows.push(["Key", `${r.key ? `${r.key} (${r.camelot})` : "none"}, profile fit ${fmtPy(r.key_confidence, 2)}`]);
  }
  if (r.loudness_lufs !== null && r.loudness_lufs !== undefined) {
    rows.push(["Loudness / true peak", `${r.loudness_lufs} LUFS / ${r.true_peak_dbtp} dBTP (PLR ${r.plr_db} dB)`]);
  }
  if (r.phase_correlation !== null && r.phase_correlation !== undefined) {
    rows.push(["Stereo", `width ${r.stereo_width_pct} %, correlation ${r.phase_correlation}, out of phase ${r.out_of_phase_pct} %`]);
  }
  $("#dInfo").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
  $("#dMeasure").hidden = r.verdict === "ERROR";
  const canvas = $("#spec");
  $("#specBox").hidden = r.verdict === "ERROR";
  canvas.hidden = !item.view;
  $("#noview").hidden = !!item.view;
  if (item.view) drawSpectrogram(canvas, item.view, r);
}

$("#detail").addEventListener("click", (e) => {
  if (e.target.id === "noviewBtn") {
    const item = items.find((i) => i.id === selected);
    if (item) { item.state = "queued"; item.result = null; render(); run(); }
  }
  if (e.target.id === "closeDetail") closeDetail();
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
  if (!W || !H) return;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const padL = 40, padB = 24, padT = 8, gap = 12;
  const sideW = Math.max(110, Math.round(W * 0.22));
  const sw = W - padL - sideW - gap - 8, sh = H - padT - padB;
  const topHz = v.topHz;
  const yOf = (hz) => padT + sh - (hz / topHz) * sh;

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

  g.font = "11px ui-sans-serif, system-ui, sans-serif";
  g.fillStyle = "#8a8780"; g.strokeStyle = "#2a2b2f"; g.lineWidth = 1;
  const kStep = topHz > 30000 ? 8 : topHz > 15000 ? 4 : 2;
  for (let k = 0; k * 1000 <= topHz; k += kStep) {
    const y = yOf(k * 1000);
    g.fillText(`${k}k`, 6, y + 4);
    g.beginPath(); g.moveTo(padL + sw + gap, y + 0.5); g.lineTo(W - 8, y + 0.5); g.stroke();
  }
  const secs = v.seconds, tStep = [5, 10, 15, 30, 60, 120, 300, 600].find((s) => secs / s <= 8) || 1200;
  for (let t = 0; t <= secs; t += tStep) {
    const x = padL + t / secs * sw;
    g.fillText(t >= 60 ? `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}` : `${t}s`, x - 8, H - 7);
  }

  const sx0 = padL + sw + gap, sx1 = W - 8;
  const lo = v.vmin - 20, hi = v.vmax + 5;
  const xOf = (db) => sx0 + Math.max(0, Math.min(1, (db - lo) / (hi - lo))) * (sx1 - sx0);
  g.strokeStyle = "#e8e6e1"; g.lineWidth = 1.2; g.beginPath();
  for (let row = 0; row < v.rows; row++) {
    const y = yOf((row + 0.5) / v.rows * topHz), x = xOf(v.mean[row]);
    row ? g.lineTo(x, y) : g.moveTo(x, y);
  }
  g.stroke();
  g.setLineDash([2, 3]); g.strokeStyle = "#55555a"; g.fillStyle = "#77767a";
  let lastLabelY = Infinity;
  for (const [hz, label] of MARKERS) {
    if (hz > topHz) continue;
    const y = yOf(hz);
    g.beginPath(); g.moveTo(sx0, y + 0.5); g.lineTo(sx1, y + 0.5); g.stroke();
    if (lastLabelY - y >= 12) { g.fillText(label, sx1 - 30, y - 3); lastLabelY = y; }
  }
  g.setLineDash([]);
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
let historyBuffer = [], historyTimer = null;
function addHistory(r) {               // batched: writing localStorage per file is slow for big folders
  historyBuffer.push(r);
  if (historyTimer) return;
  historyTimer = setTimeout(() => {
    historyTimer = null;
    try {
      const h = loadHistory().concat(historyBuffer);
      localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(-HISTORY_MAX)));
    } catch { /* storage full or disabled */ }
    historyBuffer = [];
    renderHistory();
  }, 1500);
}
function renderHistory() {
  const h = loadHistory();
  $("#hCount").textContent = h.length.toLocaleString();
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
