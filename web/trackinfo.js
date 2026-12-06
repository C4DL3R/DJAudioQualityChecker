// Audio Quality Checker - track info (tempo, key, energy, mood) and mix report, as HTML.
import { fmtPy } from "./core.js?v=1.2.1";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/** 128.02 -> "128", 118.47 -> "118.5" (same as fmt_bpm in the Python tool). */
export function fmtBpm(bpm) {
  if (bpm === null || bpm === undefined) return "";
  return Math.abs(bpm - Math.round(bpm)) < 0.15 ? String(Math.round(bpm)) : fmtPy(bpm, 1);
}

/** "A minor" -> "Am", "F# major" -> "F#" */
export function shortKey(key) {
  if (!key) return "";
  const [note, mode] = key.split(" ");
  return mode === "minor" ? `${note}m` : note;
}

function parseCamelot(c) {
  const m = /^(\d{1,2})([AB])$/.exec(c || "");
  return m ? { n: Number(m[1]), l: m[2] } : null;
}

/** Sort value: 1A, 1B, 2A, ... 12B */
export function camelotOrder(c) {
  const p = parseCamelot(c);
  return p ? p.n * 2 + (p.l === "B" ? 1 : 0) : null;
}

/** Keys that mix harmonically with c: the same code, one step either way, and the relative major/minor. */
export function compatibleKeys(c) {
  const p = parseCamelot(c);
  if (!p) return [];
  const step = (d) => `${((p.n - 1 + d + 12) % 12) + 1}${p.l}`;
  return [c, step(-1), step(1), `${p.n}${p.l === "A" ? "B" : "A"}`];
}

export function camelotCompatible(a, b) {
  return compatibleKeys(b).includes(a);
}

export function hasTrackInfo(r) {
  return r && r.verdict !== "ERROR" && (r.loudness_lufs !== null && r.loudness_lufs !== undefined
    || r.bpm_confidence !== null && r.bpm_confidence !== undefined);
}

function card(label, value, sub) {
  return `<div class="card"><span class="dim">${esc(label)}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ""}</div>`;
}

function check(kind, title, text) {
  const icon = { ok: "✓", bad: "✗", info: "•" }[kind];
  return `<li class="${kind}"><span class="ic">${icon}</span><b>${esc(title)}</b><span>${esc(text)}</span></li>`;
}

/** "Track info" and "Mix report" sections of the detail panel. */
export function trackHTML(r) {
  if (!hasTrackInfo(r)) return "";
  const cards = [];
  if (r.bpm !== null) {
    cards.push(card("Tempo", `${esc(fmtBpm(r.bpm))} BPM`, r.bpm_confidence >= 0.5 ? "clear beat" : "weak beat – check by ear"));
  } else {
    cards.push(card("Tempo", "–", r.bpm_confidence === null ? "track too short" : "no steady beat found"));
  }
  if (r.key) {
    const mixes = compatibleKeys(r.camelot).slice(1).join(", ");
    cards.push(card("Key", `${esc(r.key)} <span class="cam">${esc(r.camelot)}</span>`, `mixes with ${esc(mixes)}`));
  } else {
    cards.push(card("Key", "–", r.key_confidence === null ? "track too short" : "no clear key"));
  }
  if (r.energy !== null) {
    const bar = `<span class="meter"><i style="width:${r.energy * 10}%"></i></span>`;
    cards.push(card("Energy", `${r.energy}/10 ${bar}`, "from loudness, brightness, beat and tempo"));
    cards.push(card("Mood", esc(r.mood), "rough guess from energy, key and brightness"));
  }
  let html = `<h4>Track info</h4><div class="cards">${cards.join("")}</div>
    <p class="dim small">Estimated from the audio, like DJ software does: the tempo can come out at half or double speed,
    and a key is sometimes mistaken for its relative major/minor (the same Camelot number – they still mix).</p>`;

  const items = [];
  const L = r.loudness_lufs;
  if (L !== null) {
    const ctx = L >= -9.5 ? "club-loud: released dance music is usually about −9 to −6 LUFS"
      : L >= -16 ? "around streaming level (Spotify plays at −14 LUFS, Apple Music at −16)"
      : "quiet: a pre-master or a very dynamic recording";
    items.push(check("info", "Loudness", `${fmtPy(L, 1)} LUFS integrated – ${ctx}.`));
  }
  const tp = r.true_peak_dbtp;
  if (tp !== null) {
    if (tp > 0) items.push(check("bad", "True peak", `${fmtPy(tp, 1)} dBTP – over 0 dBTP: it clips on playback and after conversion.`));
    else if (tp > -1) items.push(check("bad", "True peak", `${fmtPy(tp, 1)} dBTP – above −1 dBTP: may clip once encoded to MP3/AAC/streaming.`));
    else items.push(check("ok", "True peak", `${fmtPy(tp, 1)} dBTP – leaves headroom for encoding.`));
  }
  if (r.plr_db !== null) {
    const p = r.plr_db;
    items.push(p < 8 ? check("bad", "Dynamics", `${fmtPy(p, 1)} dB peak-to-loudness – heavily limited, little punch left.`)
      : p < 12 ? check("info", "Dynamics", `${fmtPy(p, 1)} dB peak-to-loudness – typical of a loud modern master.`)
      : check("ok", "Dynamics", `${fmtPy(p, 1)} dB peak-to-loudness – dynamic, not squashed.`));
  }
  if (r.phase_correlation === null || r.phase_correlation === undefined) {
    if (r.channels === 1) items.push(check("info", "Stereo", "Mono file."));
  } else {
    const bad = r.phase_correlation < 0 || r.out_of_phase_pct > 10;
    const width = r.stereo_width_pct < 1 ? "practically mono" : `width ${fmtPy(r.stereo_width_pct, 0)} %`;
    items.push(bad
      ? check("bad", "Mono compatibility", `L/R correlation ${fmtPy(r.phase_correlation, 2)}, out of phase in ${fmtPy(r.out_of_phase_pct, 0)} % of the track – parts will drop out on mono club systems.`)
      : check("ok", "Mono compatibility", `L/R correlation ${fmtPy(r.phase_correlation, 2)} (${width}) – safe in mono.`));
  }
  if (r.bass_pct !== null) {
    const bars = [["Bass", r.bass_pct, "20–250 Hz"], ["Mids", r.mid_pct, "250 Hz–4 kHz"], ["Highs", r.treble_pct, "4 kHz+"]]
      .map(([n, v, range]) => `<div class="bal"><span>${n} <small class="dim">${range}</small></span><span class="meter"><i style="width:${Math.min(100, v)}%"></i></span><span class="num">${fmtPy(v, 0)} %</span></div>`).join("");
    items.push(`<li class="info"><span class="ic">•</span><b>Frequency balance</b><span>Share of the signal energy.${bars}</span></li>`);
  }
  if (items.length) html += `<h4>Mix report</h4><ul class="evidence">${items.join("")}</ul>`;
  return html;
}
