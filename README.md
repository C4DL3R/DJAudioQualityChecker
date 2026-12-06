# Audio Quality Checker

**Is it really 320 kbps?** This tool checks whether your audio files are actually at least as good
as a 320 kbps MP3, whatever the file says about itself. It finds:

- **Fake 320s**: a 128/192 kbps MP3 re-encoded as "320 kbps"
- **Fake lossless**: MP3/AAC audio saved as FLAC, WAV, AIFF… (also when dithered to 16-bit)
- **Low-bitrate lossy files** in any format: MP3, AAC/M4A, Ogg Vorbis, Opus…
- **Upsampled "hi-res"**: 44.1/48 kHz audio blown up to 96 kHz or more
- Sample rates too low to hold 320-class audio

It also reports **track info**: tempo (BPM), key with its Camelot code, and energy/mood.
It adds a short **mix report**: loudness in LUFS, true peak, dynamics, stereo/mono compatibility
and frequency balance.

## Use it in the browser

Open the GitHub Pages site for this repo, then drop files or whole folders on it.
The analysis runs **in your browser**: nothing is uploaded.

- **Mass checks**: drop a whole music folder. Files are checked several at a time, and the list fills
  in as results arrive.
  - Filter by verdict (FAIL, FAKE, lossless issues…) or search by name.
  - **Export CSV** or **Copy paths** for the files shown.
- **Click a file** for the detailed explanation:
  - the answer in plain words
  - what the file claims vs. what the audio shows
  - where its cut-off sits next to real encodes
  - the evidence checklist and what to do about it
  - track info, the mix report and the spectrogram
- Click a **key** (e.g. `8A`) to list the tracks that mix harmonically with it: the same Camelot number
  with the other letter, or one step either way.
- **Pass at ≥ … kHz** changes the threshold.
- **Quick** analyses 3 × 30 s per file.
- Untick **Track info** for a faster quality-only check.
- Files longer than 20 minutes are sampled at 8 points.
- **History** keeps every check in this browser.

Chrome, Edge, Firefox and Safari decode MP3, FLAC, WAV, AIFF, ALAC, AAC/M4A, Ogg Vorbis and Opus.
(ALAC is decoded by the page itself, since most browsers can't.) For WMA, MP2, APE and similar formats
use the desktop version.

To run the page locally: `python -m http.server` in this folder, then open http://localhost:8000.
Opening `index.html` directly from disk won't work, because browsers block module workers on `file://`.

## Desktop version (every format FFmpeg reads)

Requirements: Python 3.9+, **FFmpeg** on PATH, and `pip install -r requirements.txt`.

- GUI: double-click `AudioQualityChecker.bat`, or run `python aqc_gui.py`.
- CLI:
  ```
  check.bat "D:\Music\Some Album"                     # folder, recursive
  check.bat song.mp3 other.flac -v                     # verbose reasoning
  check.bat "D:\Music" --csv report.csv --plot plots   # CSV + spectrogram PNGs
  check.bat --show-history 20
  ```
  Other options: `--json FILE`, `-j N`, `--max-seconds N`, `--min-cutoff HZ`, `--no-recursive`,
  `--no-history`, `--no-track-info`, `-q`. The exit code is 0 if everything passes, 1 if anything fails or is
  borderline, and 2 on errors.

## Verdicts

| Verdict | Meaning |
|---|---|
| **PASS** | Lossless or full-band content, or a cut-off at ≥ 20 kHz (320 kbps class) |
| **BORDERLINE** | Cut-off at 19–20 kHz: 224–256 kbps / LAME V0 class. Close to 320, but below it |
| **FAIL** | Encoder cut-off below 19 kHz (≤ 192 kbps class), or sample rate < 40 kHz |
| **INCONCLUSIVE** | The highs fade out without an encoder signature (dark, old or lo-fi master), or they were already too quiet to judge, or the file is silent |
| **ERROR** | The file could not be read |

**FAKE** flag: the file is lossless or declares ≥ 300 kbps, but the audio shows a lower-quality
lossy source. Each result also includes the estimated source class, the "≈ MP3" equivalent, the
usable frequency range, a confidence score and per-slice cut-offs.

## How it works

Lossy encoders remove high frequencies with a steep low-pass filter. The corner frequency depends
on the bitrate. That "cliff" survives any later re-encoding or conversion to lossless.

1. The file is decoded at its native sample rate (FFmpeg on desktop, the browser on the web).
   All channels are used.
2. The checker computes averaged spectra: Hann window, FFT 8192, 50 % overlap. Frames quieter
   than −70 dBFS are skipped. The whole track is split into up to 8 time slices.
3. In each slice it looks for the steepest drop in 100 Hz bands above 5 kHz. The cliff counts as an
   **encoder cut** only if the region above it is one of these:
   - digital silence (≥ 60 dB below the 2–8 kHz reference)
   - a flat noise floor
   - static noise that does **not** follow the music over time (correlation test). This exposes
     lossy files dithered to 16-bit, including noise-shaped dither.
4. A cliff where the content was already more than 50 dB down is *not* counted. Encoders drop
   inaudible highs at any bitrate, and very dark recordings do this even at 320 kbps.
5. The slices vote. The agreed cut-off is mapped to a bitrate class. The declared format and
   bitrate are then compared with what the audio shows.

### Lossless files
FLAC, WAV, AIFF and ALAC get extra checks:

| Lossless check | Meaning |
|---|---|
| genuine | no sign of a lossy source, upsampling or padding |
| FAKE lossless (lossy source) | encoder cut-off below 320 kbps class: it was made from an MP3/AAC |
| probably not lossless | the highs stop exactly where 320 kbps encoders cut (or the master had a steep 20 kHz filter) |
| upsampled | 44.1/48 kHz audio in a 88.2/96/192 kHz file |
| padded bit depth | e.g. only 16 of 24 bits used: the lowest bits are zero everywhere |

### Track info and mix report
These are estimates, like in any DJ software. Fabl and similar sites use the same kinds of methods.

- **Tempo**: spectral-flux onsets of a mono copy at ~11 kHz, autocorrelation, and a comb over 8 beats
  with a mild preference for 120 BPM. The tempo is doubled when the off-beats are as strong as the beats
  (so drum & bass reads 174, not 87). The period is then refined from the autocorrelation peaks.
  Half/double-tempo mistakes are still possible.
- **Key**: peak-picked chroma (55 Hz–2 kHz, A = 440 Hz) matched against Krumhansl–Kessler profiles
  for the 24 keys, then given as a Camelot code. Relative major/minor mix-ups can happen; they have
  the same Camelot number and still mix. Tempo and key use the first 10 minutes.
- **Energy (1–10) / mood** (Happy, Aggressive, Relaxed, Sad): a heuristic from loudness, brightness,
  beat clarity, tempo and major/minor. Not a trained model.
- **Loudness**: BS.1770 integrated LUFS (K-weighting, 400 ms blocks, −70 LUFS and −10 LU gates).
  It matches FFmpeg's `ebur128` within 0.1 LU.
- **True peak**: 4× oversampled (16-tap windowed-sinc interpolation per phase). It is flagged when above −1 dBTP.
- **Dynamics**: the peak-to-loudness ratio (PLR). **Stereo**: width (side energy share), L/R correlation,
  and the share of 400 ms blocks with negative correlation. Over 10 % means parts will drop out in mono.
- **Frequency balance**: the energy shares of bass (20–250 Hz), mids (250 Hz–4 kHz) and highs.

Not included: genre (Fabl uses a trained 400-style model), record-label matching and AI-music
detection. These need large trained models or server-side databases.

### Calibration
Measured cut-offs for LAME CBR (calibration): 128k → 16.8 kHz, 160k → 17.4, 192k → 18.9,
224/256k → 19.6, 320k → 20.2 kHz. Lossless 44.1 kHz audio reaches ~21.5–22 kHz.

### Limits
- A steep mastering low-pass at ~20 kHz looks the same as a 320 kbps encode. Both pass.
- High-quality codecs that keep the full band (Opus, Vorbis q6+, some AAC) can look lossless.
  That is fine for the question "≥ 320 kbps MP3 quality?".
- Some genuine masters are lowpassed hard (for example at 16 kHz). These show up as FAIL with the
  reason given. If provenance matters, check the spectrogram.
- The thresholds were calibrated on synthetic test material. They are constants at the top of
  `audio_quality_checker.py` and `web/core.js`.

## Repository layout

| Path | What |
|---|---|
| `index.html`, `web/app.js` | the web page |
| `web/core.js` | analysis (a port of the Python reference that gives the same results) |
| `web/alac.js` | ALAC (Apple Lossless) decoder, bit-identical to FFmpeg's |
| `web/features.js` | tempo, key, energy, loudness, mix report (a port of `track_features.py`) |
| `web/explain.js`, `web/trackinfo.js` | the plain-language explanation and the track info panel |
| `web/probe.js` | header parsing (codec, native sample rate, declared bitrate) + WAV/AIFF decoding |
| `web/worker.js` | runs the analysis off the main thread |
| `web/test.mjs` | parity test: `node web/test.mjs <folder with audio>` compares web and Python results |
| `audio_quality_checker.py` | desktop CLI and the reference analysis |
| `track_features.py` | reference tempo / key / energy / loudness / mix report |
| `aqc_gui.py`, `*.bat` | desktop GUI and Windows launchers |

## Publishing on GitHub Pages
1. Create a repo on GitHub. Name it `<user>.github.io` if you want the site at the root URL;
   any other name is served at `https://<user>.github.io/<repo>/`.
2. Push this folder to the repo's `main` branch.
3. In the repo, go to **Settings → Pages → Build and deployment**. Choose "Deploy from a branch",
   pick `main` and `/ (root)`, and save.

The page has no build step. `.nojekyll` makes GitHub serve the files exactly as they are.
