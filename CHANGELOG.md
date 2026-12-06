# Changelog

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
