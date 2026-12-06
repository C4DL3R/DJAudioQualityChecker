# Changelog

## 1.2.2
- **ALAC in every browser.** The page now decodes Apple Lossless itself (`web/alac.js`), so ALAC
  files work in Firefox, Chrome and Edge, not only Safari. The output is bit-identical to FFmpeg's
  decoder (`web/test.mjs` checks this).
- Long ALAC files (and Quick mode) are sampled instead of decoded whole.

## 1.2.1
- Mass checks: a **Now checking** strip above the list shows the files being checked, with progress,
  wherever they are in a long list. Click one to jump to its row.
- Each file shows its stage (decoding, analysing, track info) and percentage.
- A file the browser can't decode, or an analysis that crashes (e.g. out of memory), now becomes an
  ERROR instead of stopping the run. The crashed worker is replaced.
- Script URLs carry the version (`?v=1.2.1`), so after an update the browser can't mix old cached
  scripts with new ones.

## 1.2.0
- **Mass checks** in the web version. Drop a whole folder (or several) and files are checked in
  parallel, with overall progress, files/s and time left.
  - The list shows the folder of each file. It can be filtered by verdict, by FAKE or by lossless
    issue, and searched by name.
  - Export CSV and Copy paths work on the files shown.
- **Detailed explanation** when you click a file:
  - a plain answer ("Yes / Almost / No")
  - what the file claims vs. what the audio shows
  - a scale with the cut-offs of real encodes
  - a checklist of the evidence
  - advice on what to do
- **Lossless checks** for FLAC/WAV/AIFF/ALAC: fake lossless (lossy source), a "lossy source?" warning
  for cut-offs exactly at 320 kbps, upsampled hi-res and padded bit depth (e.g. 16 bits in a 24-bit file).
- Long files (over 20 min) are sampled at 8 points instead of decoded whole. Quick mode now takes
  3 × 30 s spread over the track.
- **Track info** (new `track_features.py`, ported to `web/features.js`):
  - tempo (BPM)
  - key with Camelot code; click a key in the list to see the tracks that mix with it
  - energy 1–10 and a rough mood
- **Mix report**:
  - integrated loudness (BS.1770, gated LUFS)
  - true peak (4× oversampled)
  - dynamics (PLR)
  - stereo width, L/R correlation and mono compatibility
  - frequency balance
- New CSV/JSON fields: `bpm`, `key`, `camelot`, `energy`, `mood`, `loudness_lufs`, `true_peak_dbtp`
  and more. CLI `--no-track-info` (and the web "Track info" switch) skip them for faster checks.

## 1.1.0
- **Web version** for GitHub Pages: `index.html` + `web/`. Everything runs in the browser and nothing
  is uploaded. You can drop files or whole folders.
  - Each row has an inline details panel with a spectrogram.
  - Results export to CSV, and the browser keeps a history of every check.
- `web/core.js` is a port of the Python analysis that gives the same results.
  `node web/test.mjs <folder>` checks that the two agree.
- `web/probe.js` reads codec, native sample rate and declared bitrate from MP3, FLAC, WAV,
  AIFF, MP4/M4A, ADTS AAC and Ogg headers. Decoding at the native rate avoids browser
  resampling. It also decodes PCM WAV/AIFF itself.

## 1.0.0
- Desktop version: command line (`audio_quality_checker.py`, `check.bat`) and a Tk GUI (`aqc_gui.py`).
- Cut-off detection with slice voting.
- Fake 320 / fake lossless detection, including lossy audio saved with noise-shaped dither.
- Upsampled hi-res detection, and guarding against dark masters.
- CSV/JSON export, history and spectrogram plots.
