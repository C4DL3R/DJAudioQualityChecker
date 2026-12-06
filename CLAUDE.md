# Audio Quality Checker: notes for Claude

The tool checks whether audio files are really at least 320 kbps MP3 quality. It looks for the
low-pass "cliff" that lossy encoders leave in the spectrum. Start with README.md.

There are two front ends, and both must give the same results:
- **Web** (GitHub Pages): `index.html`, `web/app.js` (UI), `web/worker.js`, `web/core.js` (analysis),
  `web/probe.js` (headers + WAV/AIFF decoding) and `web/alac.js` (ALAC decoder, runs in the worker). It runs fully in the browser and uploads nothing.
- **Desktop**: `audio_quality_checker.py` (CLI + analysis; FFmpeg decodes) and `aqc_gui.py` (Tk GUI).
- Track info / mix report: `track_features.py` (reference, streams) and `web/features.js` (its port).
  UI texts live in `web/explain.js` and `web/trackinfo.js`.

## Rules
1. `audio_quality_checker.py` is the reference. `web/core.js` is a line-by-line port of it,
   including its texts. The same goes for `track_features.py` and `web/features.js`. After changing either one, update the other and run
   `node web/test.mjs <folder with audio>`. It must end with "all N files match".
   (It needs ffmpeg/ffprobe on PATH and the `.venv` with numpy.)
2. Thresholds are constants at the top of both files. Change them in both, keep the same names,
   and recalibrate against real encodes. The measured LAME cut-offs are listed in README.md.
3. Never commit audio files (see `.gitignore`). Test material lives outside the repo.
4. Keep the page static: no build step and no external CDN. It has to work from GitHub Pages
   and from `python -m http.server`. Module workers don't load from `file://`.
5. Bump `VERSION`, `__version__` in the .py file, `VERSION` in `web/core.js` and CHANGELOG.md together.
   Also change the `?v=` on every relative import in `index.html` and `web/*.js` (cache busting);
   `web/test.mjs` fails if any of them differs from `VERSION`.

## Making test files
Generate them with ffmpeg in a scratch folder, e.g. pink noise → FLAC (lossless), then encode
with LAME at 128/192/256/320 kbps, re-encode a 128 kbps file as 320 (fake 320), save it as
FLAC (fake lossless, also with `aresample=dither_method=shibata`), apply a lowpass for a dark master,
and upsample to 96 kHz.
Pink noise has no beat or key. To test tempo and key, synthesise tracks with a known key and BPM
(chords with a clear tonic, such as i–iv–V–i, plus a bass line, a kick on every beat and off-beat hats).
Check loudness and true peak against `ffmpeg -af ebur128=peak=true`.
