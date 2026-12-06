// Audio Quality Checker - plain-language explanation of a single result (HTML).
import { BORDERLINE_CUTOFF_HZ, CLIFF_MIN_DROP_DB, LOSSLESS_CHECK_LABELS, QUIET_PRECLIFF_DB, fmtPy, isLosslessCodec } from "./core.js?v=1.2.1";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const kHz = (hz) => `${fmtPy(hz / 1000, 1)} kHz`;

// Measured cut-offs of LAME CBR encodes (see README), plus genuine lossless.
export const SCALE_MARKS = [
  [16750, "128k"], [17450, "160k"], [18850, "192k"], [19550, "256k"], [20250, "320k"], [21900, "lossless"],
];

const OK = "ok", BAD = "bad", INFO = "info";
const icon = { ok: "✓", bad: "✗", info: "•" };

/** One-sentence answer to "is it at least 320 kbps quality?" */
export function headline(r) {
  switch (r.verdict) {
    case "PASS":
      if (r.classification === "lossless" || r.classification === "lossless-upsampled") {
        return "Yes – at least as good as a 320 kbps MP3. The highs reach the top of the spectrum with no encoder cut-off.";
      }
      return "Yes – on par with a 320 kbps MP3.";
    case "BORDERLINE":
      return "Almost – comparable to a 224–256 kbps MP3 (or LAME V0), just below 320 kbps.";
    case "FAIL":
      if (r.classification === "low-sample-rate") return "No – the sample rate is too low to hold 320 kbps-class audio.";
      return `No – this audio came from a ${r.estimated_bitrate.replace(/ class$/, "")} lossy source, whatever the file says.`;
    case "INCONCLUSIVE":
      if (r.classification === "silent") return "Can't tell – the file is silent or too quiet.";
      return "Can't tell from the spectrum – there is no clear encoder fingerprint either way.";
    default:
      return "The file couldn't be read.";
  }
}

function scaleBar(r, minCutoff) {
  if (!r.cutoff_hz || ["silent", "low-sample-rate"].includes(r.classification)) return "";
  const lo = 15000, hi = 22800;
  const pos = (hz) => Math.max(0, Math.min(100, (hz - lo) / (hi - lo) * 100));
  const fileHz = Math.min(r.cutoff_hz, hi);
  const marks = SCALE_MARKS.map(([hz, l]) => `<span class="mk" style="left:${pos(hz)}%"><i></i>${l}</span>`).join("");
  return `<div class="scale">
    <div class="zones">
      <span class="z FAIL" style="width:${pos(BORDERLINE_CUTOFF_HZ)}%"></span>
      <span class="z BORDERLINE" style="width:${pos(minCutoff) - pos(BORDERLINE_CUTOFF_HZ)}%"></span>
      <span class="z PASS" style="width:${100 - pos(minCutoff)}%"></span>
    </div>
    <div class="marks">${marks}</div>
    <div class="you ${r.verdict}" style="left:${pos(fileHz)}%"><b>this file</b><i></i>${kHz(r.cutoff_hz)}${r.cutoff_hz > hi ? " →" : ""}</div>
  </div>
  <div class="cap">Where the highs stop, compared with real encodes. Each bitrate cuts at its own frequency; 320 kbps keeps up to ~20.2 kHz, lossless 44.1 kHz audio reaches ~22 kHz.</div>`;
}

function evidence(r) {
  const items = [];
  const cut = r.cutoff_hz || 0;
  const sig = r.encoder_signature;
  const lossyCut = sig && r.verdict !== "PASS";

  // 1 - how high does real content go
  if (r.classification === "lossless" && !sig) {
    items.push([OK, "Highs reach the top", `Real content all the way up to ${kHz(cut)} (the file can hold up to ${kHz(r.sample_rate / 2)}).`]);
  } else {
    items.push([r.verdict === "PASS" ? OK : r.verdict === "FAIL" ? BAD : INFO, "Highest frequency with content",
      `${kHz(cut)}. A 320 kbps MP3 keeps up to ~20.2 kHz; genuine 44.1 kHz lossless reaches ~22 kHz.`]);
  }
  // 2 - sharp cliff?
  if (r.cliff_drop_db !== null) {
    const sharp = r.cliff_drop_db >= CLIFF_MIN_DROP_DB;
    items.push([sharp && lossyCut ? BAD : INFO, sharp ? "Sharp cliff at the cut-off" : "No sharp cliff",
      sharp ? `The level falls ${fmtPy(r.cliff_drop_db, 0)} dB within a few hundred Hz – a brick-wall low-pass, the way an encoder cuts. Natural recordings roll off gradually.`
        : `The steepest drop is only ${fmtPy(r.cliff_drop_db, 0)} dB – the highs fade out gradually instead of being cut off.`]);
  }
  // 3 - what's above the cliff
  const d = r.detection || "";
  if (d.startsWith("digital silence")) {
    items.push([lossyCut ? BAD : INFO, "Digital silence above the cut-off", `${fmtPy(r.floor_depth_db, 0)} dB below the music – nothing at all is left up there. An encoder threw it away.`]);
  } else if (d.startsWith("flat noise")) {
    items.push([lossyCut ? BAD : INFO, "Only a flat noise floor above the cut-off", "No music up there, just the even hiss you get when decoded lossy audio is saved as 16-bit."]);
  } else if (d.startsWith("only static noise")) {
    items.push([BAD, "Only static noise (dither) above the cut-off", `It doesn't rise and fall with the music (correlation ${r.corr_above ?? "–"}), so it's added noise, not real highs. Typical of lossy audio saved as 16-bit with noise-shaped dither.`]);
  } else if (d.startsWith("sharp drop but content")) {
    items.push([OK, "Real content above the drop", "There is a drop, but what's above it still follows the music – real highs, not an encoder cut."]);
  } else if (d.startsWith("cliff only")) {
    items.push([INFO, "Cliff only where the highs were already near-inaudible", "Encoders drop such quiet content at any bitrate, so it says nothing about the bitrate."]);
  }
  // 4 - how loud was it just below the cliff
  if (sig && r.pre_cliff_db !== null) {
    const audible = r.pre_cliff_db >= QUIET_PRECLIFF_DB;
    items.push([audible ? (lossyCut ? BAD : INFO) : INFO, "Just below the cut-off",
      audible ? `Content was only ${fmtPy(-r.pre_cliff_db, 0)} dB below the mids – audible material was cut away, not just inaudible hiss.`
        : `Content was already ${fmtPy(-r.pre_cliff_db, 0)} dB below the mids – nearly inaudible.`]);
  }
  // 5 - consistency
  if (r.slices_total) {
    const list = r.slice_cutoffs_hz.map((c) => fmtPy(c / 1000, 1)).join(", ");
    items.push([INFO, "Through the whole track", sig
      ? `${r.slices_agreeing} of ${r.slices_total} time slices show the same cut-off (${list} kHz). A constant ceiling is what an encoder leaves; music itself varies.`
      : `Checked in ${r.slices_total} time slices (${list} kHz).`]);
  }
  // 6 - claims
  const declared = r.declared_bitrate_kbps;
  if (!isLosslessCodec(r.codec) && declared) {
    const claim320 = declared >= 300;
    items.push([r.is_fake ? BAD : INFO, "Declared bitrate",
      r.is_fake ? `The file says ${Math.round(declared)} kbps, but the audio only has the bandwidth of ${r.estimated_bitrate.replace(/ class$/, "")}. Re-encoding at a higher bitrate can't bring back what was cut.`
        : `${Math.round(declared)} kbps${claim320 ? "" : " (a VBR average or a lower bitrate)"}.`]);
  }
  // 7 - lossless specifics
  if (isLosslessCodec(r.codec)) {
    if (r.effective_bits && r.bits_per_sample) {
      const padded = r.effective_bits < r.bits_per_sample && r.bits_per_sample >= 20;
      items.push([padded ? BAD : OK, "Bit depth", padded
        ? `Says ${r.bits_per_sample}-bit, but only ${r.effective_bits} bits are used – the lowest ${r.bits_per_sample - r.effective_bits} bits are always zero. It was padded from a ${r.effective_bits}-bit source.`
        : `${r.effective_bits} of ${r.bits_per_sample} bits are in use.`]);
    }
    if (r.sample_rate > 48000) {
      const up = r.lossless_check === "upsampled";
      items.push([up ? BAD : OK, "Sample rate", up
        ? `${r.sample_rate / 1000} kHz, but nothing above ${kHz(cut)} – it was upsampled from 44.1/48 kHz. Same quality as the original, just bigger.`
        : `${r.sample_rate / 1000} kHz with content up to ${kHz(cut)}.`]);
    }
  }
  if (r.sample_rate && r.sample_rate < 40000) {
    items.push([BAD, "Sample rate", `${r.sample_rate} Hz can only hold frequencies up to ${kHz(r.sample_rate / 2)}.`]);
  }
  return `<ul class="evidence">${items.map(([k, t, x]) => `<li class="${k}"><span class="ic">${icon[k]}</span><b>${esc(t)}</b><span>${esc(x)}</span></li>`).join("")}</ul>`;
}

function why(r, minCutoff) {
  const cut = r.cutoff_hz || 0;
  const rule = `PASS needs real content up to ≥ ${kHz(minCutoff)} (or no encoder cut-off at all); 19–${fmtPy(minCutoff / 1000, 1)} kHz is BORDERLINE; an encoder cut-off below 19 kHz is FAIL.`;
  let text;
  switch (r.classification) {
    case "lossless": text = r.encoder_signature
      ? `The only wall is at ${kHz(cut)}, above anything lossy encoders keep – that's the normal anti-alias filter of digital audio.`
      : `No encoder cut-off anywhere; content reaches ${kHz(cut)}.`; break;
    case "lossless-upsampled": text = `Content stops at ${kHz(cut)}, the limit of 44.1/48 kHz audio, in a ${r.sample_rate / 1000} kHz file: lossless, but upsampled.`; break;
    case "high-320": text = r.encoder_signature
      ? `Cut-off at ${kHz(cut)} ≥ ${kHz(minCutoff)}: that's where 320 kbps encoders cut (a steep mastering filter looks the same).`
      : `Content reaches ${kHz(cut)} ≥ ${kHz(minCutoff)} without an encoder cliff.`; break;
    case "high-256": text = `Encoder cut-off at ${kHz(cut)}: between 19 kHz and ${kHz(minCutoff)}, where 224–256 kbps and V0 encodes cut.`; break;
    case "medium": case "low": case "very-low":
      text = `Encoder cut-off at ${kHz(cut)}, below 19 kHz. That matches a ${r.estimated_bitrate}: the encoder had too few bits and dropped the highs.`; break;
    case "limited-bandwidth": text = r.detection.startsWith("cliff only")
      ? `There is a cut at ${kHz(cut)}, but the highs just below it were already almost silent, so it doesn't prove a low bitrate.`
      : `The highs fade out around ${kHz(cut)} without the cliff + silence an encoder leaves. Most likely the recording itself is dark (old, lo-fi or filtered master).`; break;
    case "low-sample-rate": text = `At ${r.sample_rate} Hz nothing above ${kHz(r.sample_rate / 2)} can exist – below what a 320 kbps MP3 keeps.`; break;
    case "silent": text = "No audible content was found."; break;
    default: text = r.summary;
  }
  return `<p>${esc(text)}</p><p class="dim small">${esc(rule)}</p>`;
}

function advice(r) {
  const lc = r.lossless_check;
  if (r.verdict === "ERROR") return "Try another browser, or the desktop version (it reads every format FFmpeg supports).";
  if (lc === "lossy-source") return "Replace it with a genuine lossless or a real 320 kbps copy. Converting this file can't restore the missing highs – and as a lossless file it only wastes space.";
  if (r.is_fake) return "Replace it with a better source (lossless or a genuine 320 kbps file). Re-encoding it at 320 kbps can't bring back what the lower bitrate removed.";
  if (r.verdict === "FAIL") return "Replace it with a better source if you play it on a big system; the missing highs are audible on good speakers and in clubs.";
  if (r.verdict === "BORDERLINE") return "Fine for most listening and DJ use, but not 320 kbps. Replace it only if you need strict 320 / lossless.";
  if (lc === "likely-lossy-source") return "Fine for 320-quality playback. But if you paid for lossless, it was probably made from a 320 kbps file – check the source.";
  if (lc === "upsampled") return "Quality is fine, but it's not real hi-res: a 44.1/48 kHz copy would sound the same and be smaller.";
  if (lc === "padded-bit-depth") return "Quality is fine, but it's not real 24-bit: a 16-bit copy would sound the same and be smaller.";
  if (r.verdict === "INCONCLUSIVE") return "Look at the spectrogram: if the highs stop at a perfectly straight horizontal line through the whole track, it's probably a transcode; if they fade unevenly with the music, it's the recording.";
  return "Nothing to do.";
}

function losslessSection(r) {
  if (!r.lossless_check) return "";
  const good = r.lossless_check === "genuine";
  const bad = ["lossy-source", "likely-lossy-source"].includes(r.lossless_check);
  const text = {
    "genuine": "No sign of a lossy source, upsampling or padding: this looks like real lossless audio.",
    "lossy-source": `It's a lossless container holding audio from a ${r.estimated_bitrate} lossy file.`,
    "likely-lossy-source": "The highs stop exactly where a 320 kbps MP3/AAC cuts. Real lossless usually goes higher – unless the master had a steep filter.",
    "upsampled": "Real lossless, but blown up from 44.1/48 kHz: the extra sample rate holds nothing.",
    "padded-bit-depth": `Real lossless, but padded: only ${r.effective_bits} of ${r.bits_per_sample} bits are used.`,
    "unclear": "The highs are too weak to judge whether a lossy file was involved.",
  }[r.lossless_check];
  return `<h4>Lossless check: <span class="${good ? "PASS" : bad ? "FAIL" : "BORDERLINE"}">${esc(LOSSLESS_CHECK_LABELS[r.lossless_check])}</span></h4><p>${esc(text)}</p>`;
}

/** Full explanation HTML for the detail panel. */
export function explainHTML(r, minCutoff) {
  if (r.verdict === "ERROR") {
    return `<p class="answer">${esc(headline(r))}</p><p class="dim">${esc(r.error)}</p><h4>What to do</h4><p>${esc(advice(r))}</p>`;
  }
  const claims = isLosslessCodec(r.codec)
    ? `${r.codec.toUpperCase()} – lossless${r.bits_per_sample ? `, ${r.bits_per_sample}-bit` : ""}, ${fmtPy(r.sample_rate / 1000, 1)} kHz`
    : `${r.codec.toUpperCase()}${r.declared_bitrate_kbps ? ` at ${Math.round(r.declared_bitrate_kbps)} kbps` : ""}, ${fmtPy(r.sample_rate / 1000, 1)} kHz`;
  return `<p class="answer">${esc(headline(r))}</p>
    <div class="claims"><div><span class="dim">The file says</span>${esc(claims)}</div>
      <div><span class="dim">The audio shows</span>${esc(r.estimated_bitrate || "–")}</div></div>
    ${scaleBar(r, minCutoff)}
    ${losslessSection(r)}
    <h4>Why ${esc(r.verdict)}</h4>${why(r, minCutoff)}
    <h4>Evidence</h4>${evidence(r)}
    <h4>What to do</h4><p>${esc(advice(r))}</p>`;
}
