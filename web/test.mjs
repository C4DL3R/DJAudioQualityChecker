// Parity test: web/core.js + web/probe.js against the Python reference.
//
//   node web/test.mjs <folder or files...>
//
// For every audio file it
//   1. runs audio_quality_checker.py (the reference) and collects its JSON,
//   2. decodes the file with ffmpeg exactly like the Python tool does and runs core.js,
//   3. compares verdict, class, cut-off, flags and confidence,
//   4. checks probe.js (codec, sample rate) against ffprobe's answer, and
//   5. for WAV/AIFF, checks probe.js's own PCM decoder against ffmpeg.
// Needs ffmpeg/ffprobe on PATH and Python with numpy (.venv is used if present).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Cache busting: every relative import in the page carries ?v=<VERSION>. They must all match,
// or browsers mix old cached modules with new ones (and load two copies of a module).
const version = readFileSync(join(root, "VERSION"), "utf8").trim();
const stale = [];
for (const f of ["index.html", ...readdirSync(join(root, "web")).filter((n) => n.endsWith(".js")).map((n) => "web/" + n)]) {
  const src = readFileSync(join(root, f), "utf8");
  for (const m of src.matchAll(/(?:from |new URL\(|src=)"(\.\/[\w]+\.js|web\/app\.js)(\?v=[\d.]+)?"/g)) {
    if (m[2] !== `?v=${version}`) stale.push(`${f}: ${m[0]}`);
  }
}
if (stale.length) {
  console.error(`imports without ?v=${version}:\n  ${stale.join("\n  ")}`);
  process.exit(1);
}
const { analysePCM } = await import(`./core.js?v=${version}`);
const { AUDIO_EXTENSIONS, declaredKbps, decodePCM, extOf, probe } = await import(`./probe.js?v=${version}`);
const { decodeAlac, parseAlac } = await import(`./alac.js?v=${version}`);
const args = process.argv.slice(2);
if (!args.length) {
  console.error("usage: node web/test.mjs <folder or audio files...>");
  process.exit(2);
}
const files = [];
for (const a of args) {
  const p = resolve(a);
  if (statSync(p).isDirectory()) {
    const walk = (d) => readdirSync(d).sort().forEach((n) => {
      const f = join(d, n);
      if (statSync(f).isDirectory()) walk(f);
      else if (AUDIO_EXTENSIONS.has(extOf(n))) files.push(f);
    });
    walk(p);
  } else files.push(p);
}

const venvPy = [join(root, ".venv", "Scripts", "python.exe"), join(root, ".venv", "bin", "python")].find(existsSync);
const python = process.env.PYTHON || venvPy || "python";
const out = join(mkdtempSync(join(tmpdir(), "aqc-")), "ref.json");
console.log(`reference: ${python} audio_quality_checker.py (${files.length} files)`);
try {
  execFileSync(python, [join(root, "audio_quality_checker.py"), "-q", "--no-history", "--json", out, ...files],
    { stdio: ["ignore", "ignore", "inherit"] });
} catch (e) {
  if (e.status === 2 || !existsSync(out)) throw e;   // exit 1 just means "some files failed the check"
}
const ref = new Map(JSON.parse(readFileSync(out, "utf8")).map((r) => [resolve(r.path), r]));

function ffmpegDecode(path, channels) {
  const ch = channels >= 2 ? 2 : 1;
  const raw = execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-i", path, "-map", "0:a:0", "-vn",
    "-ac", String(ch), "-f", "f32le", "-acodec", "pcm_f32le", "-"], { maxBuffer: 2 ** 31 });
  const all = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  const n = all.length / ch;
  const outCh = Array.from({ length: ch }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) outCh[c][i] = all[i * ch + c];
  return outCh;
}

let failures = 0;
const fail = (name, msg) => { failures++; console.log(`  FAIL ${name}: ${msg}`); };
for (const f of files) {
  const name = basename(f);
  const r = ref.get(resolve(f));
  if (!r) { fail(name, "no reference result"); continue; }
  const u8 = new Uint8Array(readFileSync(f));
  const info = probe(u8);
  if (r.verdict === "ERROR") {
    console.log(`  ok   ${name}: reference could not read it (${r.error})`);
    continue;
  }
  // probe.js vs ffprobe
  if (info.sampleRate !== r.sample_rate) fail(name, `probe sample rate ${info.sampleRate} != ${r.sample_rate}`);
  if (info.codec !== r.codec) fail(name, `probe codec ${info.codec} != ${r.codec}`);
  // duration estimate from headers (used to sample long files)
  if (info.durationEst !== undefined && r.duration_s > 1 && Math.abs(info.durationEst - r.duration_s) / r.duration_s > 0.03) {
    fail(name, `probe duration ${info.durationEst.toFixed(2)} s != ${r.duration_s.toFixed(2)} s`);
  }
  if (info.durationEst === undefined && r.duration_s > 1) console.log(`  note ${name}: no duration estimate from headers (${info.codec})`);
  // the browser path for PCM files
  if (info.pcm) {
    const mine = decodePCM(u8, info.pcm), theirs = ffmpegDecode(f, info.channels > 2 ? 99 : info.channels);
    if (mine.length === theirs.length) {
      let maxd = 0;
      for (let c = 0; c < mine.length; c++) {
        const n = Math.min(mine[c].length, theirs[c].length);
        if (mine[c].length !== theirs[c].length) fail(name, `PCM length ${mine[c].length} != ${theirs[c].length}`);
        for (let i = 0; i < n; i++) maxd = Math.max(maxd, Math.abs(mine[c][i] - theirs[c][i]));
      }
      if (maxd > 1e-6) fail(name, `PCM decode differs from ffmpeg (max diff ${maxd})`);
    }
  }
  // the browser path for ALAC (web/alac.js): must be bit-identical to ffmpeg
  if (info.codec === "alac" && info.channels <= 2) {
    const cfg = parseAlac(u8);
    if (!cfg) fail(name, "alac.js found no ALAC track");
    else {
      const mine = decodeAlac(u8, cfg), theirs = ffmpegDecode(f, info.channels);
      let diffs = 0;
      for (let c = 0; c < theirs.length; c++) {
        if (mine[c].length !== theirs[c].length) fail(name, `ALAC length ${mine[c].length} != ${theirs[c].length}`);
        for (let i = 0; i < Math.min(mine[c].length, theirs[c].length); i++) if (mine[c][i] !== theirs[c][i]) diffs++;
      }
      if (diffs) fail(name, `ALAC decode differs from ffmpeg in ${diffs} samples`);
    }
  }
  // core.js with the same PCM and metadata the Python tool saw
  const chs = ffmpegDecode(f, r.channels);
  const meta = { codec: r.codec, container: r.container, sampleRate: r.sample_rate, channels: r.channels,
    bitsPerSample: r.bits_per_sample, declaredBitrateKbps: r.declared_bitrate_kbps, duration: r.duration_s };
  const t0 = performance.now();
  const { result: j } = analysePCM(f, chs, meta, {});
  const ms = performance.now() - t0;
  const diffs = [];
  for (const k of ["verdict", "classification", "is_fake", "encoder_signature", "equivalent_mp3_kbps", "detection",
    "slices_agreeing", "slices_total", "lossless_check", "effective_bits"]) {
    if (j[k] !== r[k]) diffs.push(`${k}: js=${j[k]} py=${r[k]}`);
  }
  if (Math.abs((j.cutoff_hz || 0) - (r.cutoff_hz || 0)) > 100) diffs.push(`cutoff: js=${j.cutoff_hz} py=${r.cutoff_hz}`);
  if (Math.abs((j.pre_cliff_db ?? 0) - (r.pre_cliff_db ?? 0)) > 0.5) diffs.push(`pre_cliff_db: js=${j.pre_cliff_db} py=${r.pre_cliff_db}`);
  if ((j.corr_above === null) !== (r.corr_above === null) || Math.abs((j.corr_above ?? 0) - (r.corr_above ?? 0)) > 0.05) diffs.push(`corr_above: js=${j.corr_above} py=${r.corr_above}`);
  if (Math.abs(j.confidence - r.confidence) > 0.05) diffs.push(`confidence: js=${j.confidence} py=${r.confidence}`);
  // track info and mix report (track_features.py / features.js)
  for (const k of ["key", "camelot", "mood", "energy"]) if (j[k] !== r[k]) diffs.push(`${k}: js=${j[k]} py=${r[k]}`);
  for (const [k, tol] of [["bpm", 0.05], ["bpm_confidence", 0.02], ["key_confidence", 0.02], ["loudness_lufs", 0.1],
    ["true_peak_dbtp", 0.1], ["plr_db", 0.1], ["stereo_width_pct", 0.1], ["phase_correlation", 0.01],
    ["out_of_phase_pct", 0.1], ["bass_pct", 0.1], ["mid_pct", 0.1], ["treble_pct", 0.1]]) {
    if ((j[k] === null) !== (r[k] === null) || Math.abs((j[k] ?? 0) - (r[k] ?? 0)) > tol + 1e-9) diffs.push(`${k}: js=${j[k]} py=${r[k]}`);
  }
  if (j.summary !== r.summary) diffs.push(`summary differs:\n      js: ${j.summary}\n      py: ${r.summary}`);
  if (JSON.stringify(j.notes) !== JSON.stringify(r.notes)) diffs.push(`notes: js=${JSON.stringify(j.notes)} py=${JSON.stringify(r.notes)}`);
  // declared bitrate as the browser would compute it (informational, ffprobe differs a little)
  const decl = declaredKbps(info, u8.length, chs[0].length / r.sample_rate);
  if (diffs.length) fail(name, diffs.join("; "));
  else console.log(`  ok   ${name}: ${j.verdict} ${j.cutoff_hz} Hz, ${j.bpm ?? "-"} BPM ${j.camelot || "-"} ${j.loudness_lufs} LUFS (${ms.toFixed(0)} ms; declared ${decl ? decl.toFixed(0) : "-"} vs ffprobe ${r.declared_bitrate_kbps ?? "-"} kbps)`);
}
console.log(failures ? `\n${failures} problem(s)` : `\nall ${files.length} files match the Python reference`);
process.exit(failures ? 1 : 0);
