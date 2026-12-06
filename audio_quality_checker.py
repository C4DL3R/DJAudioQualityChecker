#!/usr/bin/env python3
"""
Audio Quality Checker
=====================

Checks whether audio files really are at least as good as a 320 kbps MP3,
whatever their container or declared bitrate says.

How it works
------------
Lossy encoders (MP3, AAC, Vorbis, ...) throw away high frequencies with a
steep low-pass filter whose corner depends on the bitrate.  That "cliff" stays
in the audio forever: a 128 kbps MP3 re-saved as a 320 kbps MP3 or as FLAC
still has nothing above ~16-17 kHz.

The analysis:
  1. Decodes the file with FFmpeg (any format FFmpeg can read) to float PCM.
  2. Computes an averaged spectrum (Hann window, FFT 8192, 50 % overlap,
     channel power averaged, silent frames skipped) for several time slices
     across the whole track.
  3. In each slice looks for the steepest spectral cliff above 5 kHz and
     checks what lies above it: digital silence or a flat noise floor
     (dither) means an encoder low-pass; a gentle slope means natural
     roll-off of the material.
  4. Lets the slices vote, maps the cut-off to a bitrate class and compares
     it with the 320 kbps MP3 threshold.

Typical low-pass corners (LAME defaults, CBR):
    128 kbps ~17.0 kHz | 160 ~17.5 | 192 ~18.6 | 224 ~19.4 | 256 ~19.7 | 320 ~20.5
    Lossless 44.1/48 kHz audio normally extends to 21-24 kHz.

Run ``python audio_quality_checker.py --help`` for usage.
"""
from __future__ import annotations

import argparse
import csv
import datetime as _dt
import json
import os
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Callable, Iterable, Optional

import numpy as np

from track_features import TrackFeatures

__version__ = "1.2.2"

AUDIO_EXTENSIONS = {
    ".mp3", ".mp2", ".flac", ".wav", ".wave", ".aif", ".aiff", ".aifc", ".m4a",
    ".m4b", ".mp4", ".aac", ".alac", ".ogg", ".oga", ".opus", ".wma", ".wv",
    ".ape", ".tak", ".tta", ".dsf", ".dff", ".mka", ".webm", ".ac3", ".dts",
    ".caf", ".mpc", ".spx", ".w64", ".rf64",
}

LOSSLESS_CODECS = {
    "flac", "alac", "wavpack", "ape", "tak", "tta", "mlp", "truehd", "shorten",
    "mp4als", "dsd_lsbf", "dsd_msbf", "dsd_lsbf_planar", "dsd_msbf_planar",
}

# Minimum *measured* cut-off (Hz, as this analyser reports it) for each LAME
# CBR bitrate. Calibrated by encoding the same source at every bitrate:
#   96k->15.35  112k->15.45  128k->16.75  160k->17.45  192k->18.85
#   224k/256k->19.55  320k->20.25 kHz
# (224 and 256 kbps share nearly the same low-pass, so 224 is folded into 256.)
MP3_EQUIVALENCE = [
    (64, 10500), (80, 13000), (96, 15000), (112, 15400), (128, 16400),
    (160, 17200), (192, 18500), (256, 19300), (320, 20000),
]

# ---- analysis parameters -------------------------------------------------
FFT_SIZE = 8192
HOP = FFT_SIZE // 2
BLOCK_SECONDS = 5.0          # spectra are accumulated in blocks of this length
SPECTRO_COLUMN_SECONDS = 0.5 # time resolution of the plotted spectrogram
SPECTRO_BIN_GROUP = 4        # FFT bins averaged per plotted spectrogram row
MAX_SLICES = 8               # blocks are grouped into at most this many slices
SILENCE_RMS = 10 ** (-70 / 20)   # frames quieter than -70 dBFS are ignored
DB_FLOOR = -160.0            # clamp for log of (near) zero magnitudes
BAND_HZ = 100.0              # analysis band width above SEARCH_START_HZ
SEARCH_START_HZ = 5000.0
REF_BAND = (2000.0, 8000.0)  # reference loudness band

# cliff detection thresholds
CLIFF_SIDE_BANDS = 4         # bands averaged on each side of a candidate cliff
CLIFF_MIN_DROP_DB = 18.0     # level difference across the cliff
SILENCE_DEPTH_DB = 60.0      # floor this far below reference = digital silence
FLAT_FLOOR_SPREAD_DB = 3.0   # std-dev of a flat (dither) noise floor
FLAT_FLOOR_DEPTH_DB = 35.0   # a flat floor must still be this far below reference
CONTENT_DB_BELOW_REF = 45.0  # "content ceiling" = highest band above ref-45 dB
SLICE_AGREE_HZ = 400.0
# Temporal test: real content rises and falls with the music, dither/silence doesn't.
DEAD_CORR_MAX = 0.3          # correlation with the music below which a band is "dead"
CORR_CONTRAST_MIN = 0.4      # bands below the cliff must follow the music this much more
# If the content just below a cliff is already this far below the 2-8 kHz reference,
# the cliff may just be the encoder dropping inaudible highs (happens at any bitrate,
# e.g. very dark recordings encoded at 320 kbps) - so it is no proof of a low bitrate.
QUIET_PRECLIFF_DB = -50.0

# Default pass threshold: cut-off at or above this counts as 320-class.
DEFAULT_MIN_CUTOFF_HZ = 20000.0
BORDERLINE_CUTOFF_HZ = 19000.0

# verdict labels
PASS, BORDERLINE, FAIL, INCONCLUSIVE, ERROR = (
    "PASS", "BORDERLINE", "FAIL", "INCONCLUSIVE", "ERROR")


# ==========================================================================
# Probing / decoding
# ==========================================================================
def _require_tool(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise RuntimeError(
            f"'{name}' was not found on PATH. Install FFmpeg (https://ffmpeg.org) "
            "and make sure ffmpeg and ffprobe are on PATH.")
    return path


def _no_window_flags() -> int:
    return subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0  # type: ignore[attr-defined]


def probe(path: str) -> dict:
    """Return basic stream info using ffprobe."""
    cmd = [_require_tool("ffprobe"), "-v", "error", "-print_format", "json",
           "-show_format", "-show_streams", "-select_streams", "a:0", path]
    out = subprocess.run(cmd, capture_output=True, creationflags=_no_window_flags())
    if out.returncode != 0:
        raise RuntimeError(out.stderr.decode("utf-8", "replace").strip() or "ffprobe failed")
    data = json.loads(out.stdout.decode("utf-8", "replace") or "{}")
    streams = data.get("streams") or []
    if not streams:
        raise RuntimeError("no audio stream found")
    st, fmt = streams[0], data.get("format", {})

    def _int(v):
        try:
            return int(float(v))
        except (TypeError, ValueError):
            return None

    codec = st.get("codec_name", "unknown")
    bit_rate = _int(st.get("bit_rate")) or _int(fmt.get("bit_rate"))
    bits = _int(st.get("bits_per_raw_sample")) or _int(st.get("bits_per_sample")) or None
    lossless = codec in LOSSLESS_CODECS or codec.startswith("pcm_")
    return {
        "codec": codec,
        "codec_long": st.get("codec_long_name", ""),
        "container": fmt.get("format_name", ""),
        "sample_rate": _int(st.get("sample_rate")) or 0,
        "channels": _int(st.get("channels")) or 0,
        "bits_per_sample": bits,
        "declared_bitrate": bit_rate,
        "duration": float(fmt.get("duration") or st.get("duration") or 0.0),
        "lossless_codec": lossless,
    }


# ==========================================================================
# Spectral analysis
# ==========================================================================
@dataclass
class SpectralData:
    sample_rate: int
    freqs: np.ndarray                 # bin centre frequencies
    block_db: list                    # per block mean dB spectrum (np.ndarray or None)
    block_frames: list                # non-silent frames per block
    analysed_seconds: float
    band_centres: np.ndarray          # centres of the analysis bands (Hz)
    frame_bands: np.ndarray           # (frames, bands) per-frame band levels, dB
    frame_ref: np.ndarray             # (frames,) per-frame reference (2-8 kHz) level, dB
    frame_block: np.ndarray           # (frames,) block index of each frame
    or_bits: int = 0                  # OR of all samples as 24-bit integers (bit-depth check)
    spectrogram: Optional[np.ndarray] = None   # (blocks, bins) for plotting


def band_layout(freqs: np.ndarray, sample_rate: int):
    """Contiguous BAND_HZ-wide bands from SEARCH_START_HZ up to Nyquist-100 Hz.

    Returns (bin start indices, end index, bins per band, band centres)."""
    nyq = sample_rate / 2.0
    edges = np.arange(SEARCH_START_HZ, nyq - 100.0 + 1e-9, BAND_HZ)
    if len(edges) < 2:
        return np.array([], int), 0, np.array([]), np.array([])
    idx = np.searchsorted(freqs, edges)
    starts, end = idx[:-1], int(idx[-1])
    counts = np.diff(idx)
    keep = counts > 0
    return starts[keep], end, counts[keep], ((edges[:-1] + edges[1:]) / 2)[keep]


def _bands_of(db: np.ndarray, starts: np.ndarray, end: int, counts: np.ndarray) -> np.ndarray:
    """Mean dB per band for a spectrum (1-D) or a stack of spectra (2-D)."""
    sums = np.add.reduceat(db[..., :end], starts, axis=-1)
    return sums / counts


class _StderrDrain:
    """Reads a pipe in a background thread so ffmpeg can never block on it."""

    def __init__(self, pipe):
        import threading
        self.data = b""
        self._t = threading.Thread(target=self._run, args=(pipe,), daemon=True)
        self._t.start()

    def _run(self, pipe):
        chunks = []
        for chunk in iter(lambda: pipe.read(4096), b""):
            if sum(len(c) for c in chunks) < 65536:
                chunks.append(chunk)
        self.data = b"".join(chunks)

    def text(self) -> str:
        self._t.join(timeout=5)
        return self.data.decode("utf-8", "replace").strip()


def compute_spectra(path: str, sample_rate: int, channels: int,
                    max_seconds: Optional[float] = None,
                    progress: Optional[Callable[[float], None]] = None,
                    duration: float = 0.0,
                    cancel: Optional[Callable[[], bool]] = None,
                    keep_spectrogram: bool = False,
                    features: Optional[TrackFeatures] = None) -> SpectralData:
    """Decode with ffmpeg; accumulate mean-dB spectra per block plus per-frame band levels."""
    ch = 2 if channels >= 2 else 1
    cmd = [_require_tool("ffmpeg"), "-v", "error", "-nostdin", "-i", path,
           "-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", str(ch)]
    if max_seconds:
        cmd += ["-t", str(max_seconds)]
    cmd += ["-f", "f32le", "-acodec", "pcm_f32le", "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            creationflags=_no_window_flags())
    drain = _StderrDrain(proc.stderr)

    freqs = np.fft.rfftfreq(FFT_SIZE, 1.0 / sample_rate)
    b_starts, b_end, b_counts, b_centres = band_layout(freqs, sample_rate)
    ref_mask = (freqs >= REF_BAND[0]) & (freqs < min(REF_BAND[1], sample_rate / 2))
    window = np.hanning(FFT_SIZE).astype(np.float32)
    norm = 2.0 / window.sum()          # a full-scale sine reads ~0 dB
    block_len = int(BLOCK_SECONDS * sample_rate)
    bytes_per_read = HOP * 32 * ch * 4

    leftover = np.zeros((0, ch), dtype=np.float32)
    pos = 0                            # absolute sample index of leftover[0]
    block_sum: dict = {}
    block_n: dict = {}
    fb_list, fr_list, fk_list = [], [], []
    col_len = int(SPECTRO_COLUMN_SECONDS * sample_rate)
    col_sum: dict = {}
    col_n: dict = {}
    total = 0
    or_bits = 0
    cancelled = False
    try:
        while True:
            if cancel and cancel():
                cancelled = True
                break
            raw = proc.stdout.read(bytes_per_read)
            if not raw:
                break
            usable = len(raw) - (len(raw) % (4 * ch))
            data = np.frombuffer(raw[:usable], dtype=np.float32).reshape(-1, ch)
            total += len(data)
            or_bits |= int(np.bitwise_or.reduce(np.rint(data.ravel() * 8388608.0).astype(np.int64)))
            if features is not None:
                features.feed(data)
            buf = np.concatenate([leftover, data]) if len(leftover) else data
            n_frames = (len(buf) - FFT_SIZE) // HOP + 1
            if n_frames > 0:
                frames = np.lib.stride_tricks.sliding_window_view(buf, FFT_SIZE, axis=0)[::HOP][:n_frames]
                rms = np.sqrt(np.mean(np.square(frames, dtype=np.float64), axis=(1, 2)))
                keep = rms >= SILENCE_RMS
                if keep.any():
                    spec = np.fft.rfft(frames[keep] * window, axis=-1)
                    power = (spec.real ** 2 + spec.imag ** 2).mean(axis=1) * (norm * norm)
                    db = 10.0 * np.log10(np.maximum(power, 10 ** (DB_FLOOR / 10)))
                    blocks = (pos + np.nonzero(keep)[0] * HOP) // block_len
                    for b in np.unique(blocks):
                        m = blocks == b
                        s = db[m].sum(axis=0, dtype=np.float64)
                        block_sum[b] = block_sum[b] + s if b in block_sum else s
                        block_n[b] = block_n.get(b, 0) + int(m.sum())
                    if len(b_starts):
                        fb_list.append(_bands_of(db, b_starts, b_end, b_counts).astype(np.float32))
                    fr_list.append(db[:, ref_mask].mean(axis=1).astype(np.float32))
                    fk_list.append(blocks.astype(np.int32))
                    if keep_spectrogram:
                        cols = (pos + np.nonzero(keep)[0] * HOP) // col_len
                        small = db[:, :(db.shape[1] // SPECTRO_BIN_GROUP) * SPECTRO_BIN_GROUP]
                        small = small.reshape(len(db), -1, SPECTRO_BIN_GROUP).mean(axis=2)
                        for c in np.unique(cols):
                            m = cols == c
                            col_sum[c] = col_sum.get(c, 0) + small[m].sum(axis=0)
                            col_n[c] = col_n.get(c, 0) + int(m.sum())
                consumed = n_frames * HOP
                leftover = buf[consumed:].copy()
                pos += consumed
            else:
                leftover = buf.copy()
            if progress and duration > 0:
                progress(min(1.0, total / (duration * sample_rate)))
    finally:
        if proc.poll() is None:
            if cancelled:
                proc.kill()
            else:
                proc.stdout.close()
        proc.wait()
    if cancelled:
        raise RuntimeError("cancelled")
    if total == 0:
        raise RuntimeError(drain.text() or "ffmpeg could not decode the file")

    n_blocks = (pos + len(leftover)) // block_len + 1
    block_db = [block_sum[b] / block_n[b] if b in block_sum else None for b in range(n_blocks)]
    block_frames = [block_n.get(b, 0) for b in range(n_blocks)]
    nb = len(b_centres)
    spectrogram = None
    if keep_spectrogram:
        n_cols = (pos + len(leftover)) // col_len + 1
        width = len(freqs) // SPECTRO_BIN_GROUP
        spectrogram = np.full((n_cols, width), DB_FLOOR, dtype=np.float32)
        for c, v in col_sum.items():
            spectrogram[c] = v / col_n[c]
    return SpectralData(spectrogram=spectrogram,
        sample_rate=sample_rate, freqs=freqs, block_db=block_db, block_frames=block_frames,
        analysed_seconds=total / sample_rate, band_centres=b_centres,
        frame_bands=np.concatenate(fb_list) if fb_list else np.zeros((0, nb), np.float32),
        frame_ref=np.concatenate(fr_list) if fr_list else np.zeros(0, np.float32),
        frame_block=np.concatenate(fk_list) if fk_list else np.zeros(0, np.int32),
        or_bits=or_bits)


@dataclass
class SliceEvidence:
    edge_hz: float            # location of the steepest cliff
    drop_db: float            # level difference across the cliff
    floor_depth_db: float     # reference level minus level above the cliff
    floor_spread_db: float    # std-dev of bands above the cliff (flatness)
    corr_below: float         # how much bands below the cliff follow the music
    corr_above: float         # ... and above it (dither / silence => ~0)
    pre_level_db: float       # level just below the cliff relative to the reference
    has_floor_region: bool
    ceiling_hz: float         # highest band within 45 dB of reference
    encoder_cut: bool         # cliff + dead region above => lossy low-pass
    reason: str = ""


def _band_correlation(frame_bands: np.ndarray, frame_ref: np.ndarray) -> np.ndarray:
    """Pearson correlation over time of every band with the 2-8 kHz level."""
    if len(frame_ref) < 8:
        return np.full(frame_bands.shape[1], np.nan)
    x = frame_ref - frame_ref.mean()
    y = frame_bands - frame_bands.mean(axis=0)
    sx = np.sqrt((x ** 2).sum())
    sy = np.sqrt((y ** 2).sum(axis=0))
    with np.errstate(invalid="ignore", divide="ignore"):
        c = (x @ y) / (sx * sy)
    c[(sy < 1e-6) | ~np.isfinite(c)] = 0.0       # constant band (digital silence) => dead
    if sx < 1e-6:                                  # perfectly steady music: no information
        c[:] = np.nan
    return c


def analyse_slice(spec_db: np.ndarray, sd: SpectralData, frame_sel: np.ndarray) -> SliceEvidence:
    sr, freqs = sd.sample_rate, sd.freqs
    nyq = sr / 2.0
    b_starts, b_end, b_counts, centres = band_layout(freqs, sr)
    ref_mask = (freqs >= REF_BAND[0]) & (freqs < min(REF_BAND[1], nyq))
    reference = spec_db[ref_mask].mean() if ref_mask.any() else spec_db.mean()
    k = CLIFF_SIDE_BANDS
    if len(centres) < 2 * k + 2:
        return SliceEvidence(nyq, 0.0, 0.0, 0.0, np.nan, np.nan, 0.0, False, nyq, False, "band too narrow")
    bands = _bands_of(spec_db, b_starts, b_end, b_counts)

    # steepest cliff: mean of k bands below minus mean of k bands above
    cs = np.concatenate([[0.0], np.cumsum(bands)])
    i = np.arange(k, len(bands) - k)
    drops = (cs[i] - cs[i - k]) / k - (cs[i + 1 + k] - cs[i + 1]) / k
    j = int(np.argmax(drops))
    best_drop, best_i = float(drops[j]), int(i[j])
    edge = float(centres[best_i])

    floor_mask = centres >= edge + 300.0          # skip the transition band
    has_floor = int(floor_mask.sum()) >= 3
    if has_floor:
        floor_bands = bands[floor_mask]
        floor_depth = float(reference - floor_bands.mean())
        floor_spread = float(floor_bands.std())
    else:
        floor_depth, floor_spread = 0.0, 99.0

    corr = _band_correlation(sd.frame_bands[frame_sel], sd.frame_ref[frame_sel])
    below_mask = (centres >= edge - 1500) & (centres <= edge - 300)
    corr_below = float(np.nanmedian(corr[below_mask])) if below_mask.any() and not np.isnan(corr).all() else np.nan
    corr_above = float(np.nanmedian(corr[floor_mask])) if has_floor and not np.isnan(corr).all() else np.nan

    pre_mask = (centres >= edge - 1000) & (centres <= edge - 300)
    pre_level = float(bands[pre_mask].mean() - reference) if pre_mask.any() else 0.0

    above_ref = np.nonzero(bands >= reference - CONTENT_DB_BELOW_REF)[0]
    ceiling = float(centres[above_ref[-1]] + BAND_HZ / 2) if len(above_ref) else SEARCH_START_HZ

    reason = ""
    if best_drop >= CLIFF_MIN_DROP_DB and has_floor:
        if floor_depth >= SILENCE_DEPTH_DB:
            reason = "digital silence above cliff"
        elif floor_spread <= FLAT_FLOOR_SPREAD_DB and floor_depth >= FLAT_FLOOR_DEPTH_DB:
            reason = "flat noise floor above cliff"
        elif (not np.isnan(corr_above) and not np.isnan(corr_below)
              and corr_above <= DEAD_CORR_MAX and corr_below - corr_above >= CORR_CONTRAST_MIN):
            reason = "only static noise (e.g. dither) above cliff"
    return SliceEvidence(edge, best_drop, floor_depth, floor_spread, corr_below, corr_above,
                         pre_level, has_floor, ceiling, bool(reason), reason)


def _group_blocks(sd: SpectralData) -> list:
    """Combine blocks into up to MAX_SLICES slices.

    Returns a list of (frame-weighted mean dB spectrum, boolean frame selector)."""
    valid = [b for b, (db, n) in enumerate(zip(sd.block_db, sd.block_frames)) if db is not None and n > 0]
    if not valid:
        return []
    n_slices = int(min(MAX_SLICES, max(1, round(len(valid) / 3))))
    out = []
    for g in np.array_split(np.asarray(valid), n_slices):
        if len(g) == 0:
            continue
        tot = sum(sd.block_frames[b] for b in g)
        spec = sum(sd.block_db[b] * sd.block_frames[b] for b in g) / tot
        out.append((spec, np.isin(sd.frame_block, g)))
    return out


def equivalent_mp3_bitrate(cutoff_hz: float) -> Optional[int]:
    """Highest LAME CBR bitrate whose measured cut-off is at or below the cut-off."""
    best = None
    for kbps, lp in MP3_EQUIVALENCE:
        if cutoff_hz >= lp:
            best = kbps
    return best


# ==========================================================================
# Result / classification
# ==========================================================================
@dataclass
class Result:
    path: str
    verdict: str = ERROR                 # PASS / BORDERLINE / FAIL / INCONCLUSIVE / ERROR
    classification: str = ""             # lossless, high-320, high-256, medium, low, very-low, limited-bandwidth
    quality_label: str = ""
    estimated_bitrate: str = ""
    equivalent_mp3_kbps: Optional[int] = None
    cutoff_hz: Optional[float] = None
    encoder_signature: bool = False
    confidence: float = 0.0
    is_fake: bool = False                # declared quality doesn't match the audio
    summary: str = ""
    notes: list = field(default_factory=list)
    codec: str = ""
    container: str = ""
    sample_rate: int = 0
    channels: int = 0
    bits_per_sample: Optional[int] = None
    declared_bitrate_kbps: Optional[float] = None
    duration_s: float = 0.0
    analysed_s: float = 0.0
    slice_cutoffs_hz: list = field(default_factory=list)
    cliff_drop_db: Optional[float] = None
    floor_depth_db: Optional[float] = None
    high_freq_energy: str = ""
    detection: str = ""                  # why an encoder cut-off was (not) recognised
    slices_agreeing: int = 0             # time slices whose encoder cut-off agrees
    slices_total: int = 0
    pre_cliff_db: Optional[float] = None # level just below the cliff vs the 2-8 kHz reference
    corr_above: Optional[float] = None   # how much the band above the cliff follows the music (0..1)
    lossless_check: str = ""             # lossless files only: genuine / lossy-source / likely-lossy-source /
                                         #   upsampled / padded-bit-depth / unclear
    effective_bits: Optional[int] = None # bits actually used per sample (lossless integer PCM only)
    # track info and mix report (track_features.py)
    bpm: Optional[float] = None          # tempo in beats per minute
    bpm_confidence: Optional[float] = None   # 0..1, how clear the beat is
    key: str = ""                        # e.g. "A minor"
    camelot: str = ""                    # Camelot wheel code, e.g. "8A"
    key_confidence: Optional[float] = None   # 0..1, fit to the key profile
    energy: Optional[int] = None         # 1 (calm) .. 10 (intense), a rough estimate
    mood: str = ""                       # Happy / Aggressive / Relaxed / Sad, a rough estimate
    loudness_lufs: Optional[float] = None    # integrated loudness, BS.1770 gated
    true_peak_dbtp: Optional[float] = None   # 4x oversampled peak
    plr_db: Optional[float] = None       # peak-to-loudness ratio (dynamics)
    stereo_width_pct: Optional[float] = None # side energy share of the 400 ms blocks above -50 dBFS
    phase_correlation: Optional[float] = None    # L/R correlation (1 = mono, 0 = wide, < 0 = out of phase)
    out_of_phase_pct: Optional[float] = None     # share of those blocks with negative L/R correlation
    bass_pct: Optional[float] = None     # energy share 20-250 Hz
    mid_pct: Optional[float] = None      # 250-4000 Hz
    treble_pct: Optional[float] = None   # above 4 kHz
    error: str = ""
    checked_at: str = ""

    def to_row(self) -> dict:
        d = asdict(self)
        d["notes"] = " | ".join(self.notes)
        d["slice_cutoffs_hz"] = " ".join(str(int(x)) for x in self.slice_cutoffs_hz)
        return d


LOSSLESS_CHECK_LABELS = {
    "genuine": "genuine lossless",
    "lossy-source": "FAKE lossless (lossy source)",
    "likely-lossy-source": "probably not lossless (320-class lossy source?)",
    "upsampled": "upsampled (not true hi-res)",
    "padded-bit-depth": "padded bit depth",
    "unclear": "can't tell (limited bandwidth)",
}

QUALITY_LABELS = {
    "lossless": "Genuine lossless / full bandwidth",
    "lossless-upsampled": "Lossless, upsampled (not true hi-res)",
    "high-320": "High quality (320 kbps class)",
    "high-256": "High-ish (224-256 kbps / V0 class)",
    "medium": "Medium (160-192 kbps class)",
    "low": "Low (~128 kbps class)",
    "very-low": "Very low (below 128 kbps class)",
    "limited-bandwidth": "Limited bandwidth (no encoder signature)",
    "low-sample-rate": "Sample rate too low",
    "silent": "Silent / too quiet to analyse",
}


def _nanmed(xs) -> float:
    v = [x for x in xs if x is not None and not np.isnan(x)]
    return float(np.median(v)) if v else float("nan")


def classify(evidence: list, nyq: float, min_cutoff: float) -> dict:
    med = lambda xs: float(np.median(xs)) if len(xs) else 0.0
    n = len(evidence)
    cuts = [e.edge_hz for e in evidence if e.encoder_cut]
    cut_med = med(cuts)
    agreeing = [c for c in cuts if abs(c - cut_med) <= SLICE_AGREE_HZ]
    votes_needed = max(1, int(np.ceil(n / 2)))
    signature = len(agreeing) >= votes_needed
    cutoff = med(agreeing) if signature else None
    med_drop = med([e.drop_db for e in evidence])
    med_depth = med([e.floor_depth_db for e in evidence if e.has_floor_region]) if any(
        e.has_floor_region for e in evidence) else 0.0
    med_ceiling = med([e.ceiling_hz for e in evidence])

    out = {"signature": signature, "slice_cutoffs": [e.edge_hz if e.encoder_cut else e.ceiling_hz
                                                    for e in evidence],
           "drop": med_drop, "depth": med_depth, "agree": len(agreeing), "n": n,
           "pre": med([e.pre_level_db for e in evidence]),
           "corr_above": _nanmed([e.corr_above for e in evidence])}

    if signature:
        reasons = [e.reason for e in evidence if e.encoder_cut]
        out["reason"] = max(set(reasons), key=reasons.count)
        agree_frac = len(agreeing) / n
        sig_drop = med([e.drop_db for e in evidence if e.encoder_cut])
        sig_depth = med([e.floor_depth_db for e in evidence if e.encoder_cut])
        conf = 0.55 + 0.2 * agree_frac + 0.1 * min(1.0, sig_drop / 40) + 0.1 * min(1.0, max(0.0, sig_depth - 35) / 40)
        out["drop"], out["depth"] = sig_drop, sig_depth
        pre = med([e.pre_level_db for e in evidence if e.encoder_cut])
        out["pre"] = pre
        out["corr_above"] = _nanmed([e.corr_above for e in evidence if e.encoder_cut])
        if cutoff < min_cutoff and pre < QUIET_PRECLIFF_DB:
            out.update(signature=False, classification="limited-bandwidth", cutoff=cutoff,
                       bitrate="Unknown (highs too quiet to judge)", confidence=0.5,
                       reason=f"cliff only where content was already {-pre:.0f} dB down (inaudible highs dropped)")
            return out
        if cutoff >= 21000:
            cls = "lossless-upsampled" if nyq - cutoff >= 1500 and nyq > 24500 else "lossless"
            bitrate = "Lossless" if cls == "lossless" else "Lossless (upsampled)"
            conf = min(conf, 0.85)
        elif cutoff >= min_cutoff:
            cls, bitrate = "high-320", "~320 kbps class (or lossless with steep filter)"
            conf = min(conf, 0.75)   # a steep mastering filter looks the same
        elif cutoff >= BORDERLINE_CUTOFF_HZ:
            cls, bitrate = "high-256", "~224-256 kbps / V0 class"
        elif cutoff >= 17200:
            cls, bitrate = "medium", "~160-192 kbps class"
        elif cutoff >= 15800:
            cls, bitrate = "low", "~128 kbps class"
        else:
            cls, bitrate = "very-low", "below 128 kbps class"
        out.update(classification=cls, cutoff=cutoff, bitrate=bitrate, confidence=min(0.95, conf))
        return out

    # No encoder cliff: judge by how far real content reaches.
    out["reason"] = ("sharp drop but content above it follows the music" if med_drop >= CLIFF_MIN_DROP_DB
                     else "no sharp cliff")
    if med_ceiling >= 0.95 * nyq or med_ceiling >= 21000:
        out.update(classification="lossless", cutoff=med_ceiling, bitrate="Lossless",
                   confidence=0.8 if med_ceiling >= 0.95 * nyq else 0.7)
    elif med_ceiling >= min_cutoff:
        out.update(classification="high-320", cutoff=med_ceiling,
                   bitrate="No encoder cut-off found; content reaches 320 class range",
                   confidence=0.6)
    else:
        out.update(classification="limited-bandwidth", cutoff=med_ceiling,
                   bitrate="Unknown (limited bandwidth)", confidence=0.5)
    return out


def analyse_file(path: str, min_cutoff: float = DEFAULT_MIN_CUTOFF_HZ,
                 max_seconds: Optional[float] = None, keep_spectrogram: bool = False,
                 progress: Optional[Callable[[float], None]] = None,
                 cancel: Optional[Callable[[], bool]] = None, track_info: bool = True):
    """Analyse one file. Returns (Result, SpectralData|None)."""
    res = Result(path=str(path), checked_at=_dt.datetime.now().isoformat(timespec="seconds"))
    sd = None
    try:
        info = probe(str(path))
        res.codec, res.container = info["codec"], info["container"]
        res.sample_rate, res.channels = info["sample_rate"], info["channels"]
        res.bits_per_sample, res.duration_s = info["bits_per_sample"], info["duration"]
        if info["declared_bitrate"]:
            res.declared_bitrate_kbps = round(info["declared_bitrate"] / 1000, 1)
        if not res.sample_rate:
            raise RuntimeError("unknown sample rate")

        features = TrackFeatures(res.sample_rate, 2 if res.channels >= 2 else 1) if track_info else None
        sd = compute_spectra(str(path), res.sample_rate, res.channels, max_seconds,
                             progress=progress, duration=min(res.duration_s, max_seconds or 1e12),
                             cancel=cancel, keep_spectrogram=keep_spectrogram, features=features)
        res.analysed_s = round(sd.analysed_seconds, 1)
        if features is not None:
            for k, v in features.finish().items():
                setattr(res, k, v)
        slices = _group_blocks(sd)
        nyq = res.sample_rate / 2.0
        if not slices:
            res.verdict, res.classification = INCONCLUSIVE, "silent"
            res.quality_label = "Silent / too quiet to analyse"
            res.summary = "No audible content found to analyse."
            return res, sd

        evidence = [analyse_slice(spec, sd, sel) for spec, sel in slices]
        c = classify(evidence, nyq, min_cutoff)
        res.classification = c["classification"]
        res.quality_label = QUALITY_LABELS[res.classification]
        res.cutoff_hz = round(c["cutoff"])
        res.estimated_bitrate = c["bitrate"]
        res.encoder_signature = c["signature"]
        res.confidence = round(c["confidence"], 2)
        res.slice_cutoffs_hz = [round(x) for x in c["slice_cutoffs"]]
        res.cliff_drop_db = round(c["drop"], 1)
        res.floor_depth_db = round(c["depth"], 1)
        res.detection = c["reason"]
        res.slices_agreeing, res.slices_total = c["agree"], c["n"]
        res.pre_cliff_db = round(c["pre"], 1)
        res.corr_above = None if np.isnan(c["corr_above"]) else round(c["corr_above"], 2)
        d = c["depth"]
        res.high_freq_energy = ("none" if d >= 75 else "weak" if d >= 55 else
                                "moderate" if d >= 35 else "strong") if c["signature"] else "n/a"
        res.equivalent_mp3_kbps = (320 if res.classification in ("lossless", "lossless-upsampled")
                                   else equivalent_mp3_bitrate(res.cutoff_hz))
        if res.classification == "limited-bandwidth":
            res.equivalent_mp3_kbps = None      # no encoder evidence => no bitrate claim

        res.effective_bits = effective_bits(sd.or_bits, res)
        _decide_verdict(res, min_cutoff)
    except Exception as exc:  # noqa: BLE001
        res.verdict, res.error = ERROR, str(exc).splitlines()[-1] if str(exc) else repr(exc)
        res.summary = f"Could not analyse: {res.error}"
    return res, sd


def _is_lossless_codec(codec: str) -> bool:
    return codec in LOSSLESS_CODECS or codec.startswith("pcm_")


def effective_bits(or_bits: int, res: "Result") -> Optional[int]:
    """Bits per sample really in use, for lossless integer audio up to 24 bits.

    A 24-bit file whose samples are all multiples of 256 only carries 16 bits."""
    bits = res.bits_per_sample
    if (not _is_lossless_codec(res.codec) or res.codec.startswith("pcm_f") or not bits
            or bits > 24 or res.channels > 2 or or_bits == 0):
        return None
    tz = (or_bits & -or_bits).bit_length() - 1
    return max(1, min(bits, 24 - tz))


def _lossless_check(res: "Result") -> None:
    """Extra verdict for lossless containers: is the lossless file itself genuine?"""
    if not _is_lossless_codec(res.codec) or res.verdict == ERROR or res.classification == "silent":
        return
    cls, cut = res.classification, res.cutoff_hz or 0
    khz = f"{cut / 1000:.1f} kHz"
    bits, eff = res.bits_per_sample, res.effective_bits
    padded = bool(eff and bits and bits >= 20 and eff < bits)
    if res.is_fake:
        res.lossless_check = "lossy-source"
    elif cls == "high-320" and res.encoder_signature:
        res.lossless_check = "likely-lossy-source"
        res.notes.append(f"PROBABLY NOT LOSSLESS: sharp cut-off at {khz} with nothing above it, like a "
                         "320 kbps MP3/AAC. Genuine 44.1/48 kHz lossless usually reaches 21-22 kHz "
                         "(a steep mastering filter looks the same)")
    elif cls == "lossless-upsampled" or (res.sample_rate > 48000 and cut < 24500 and cls == "lossless"):
        res.lossless_check = "upsampled"
    elif cls in ("limited-bandwidth", "low-sample-rate"):
        res.lossless_check = "unclear"
    elif padded:
        res.lossless_check = "padded-bit-depth"
    else:
        res.lossless_check = "genuine"
    if padded:
        res.notes.append(f"PADDED BIT DEPTH: {bits}-bit file only uses {eff} bits "
                         f"(the lowest {bits - eff} bits of every sample are zero)")


def _decide_verdict(res: Result, min_cutoff: float) -> None:
    cls, cut = res.classification, res.cutoff_hz or 0
    khz = f"{cut / 1000:.1f} kHz"
    nyq = res.sample_rate / 2

    if cls in ("lossless", "lossless-upsampled", "high-320"):
        res.verdict = PASS
    elif cls == "high-256":
        res.verdict = BORDERLINE
    elif cls == "limited-bandwidth":
        res.verdict = INCONCLUSIVE
    else:
        res.verdict = FAIL

    if cls == "lossless":
        res.summary = (f"Content extends to {khz} with no lossy-encoder cut-off. "
                       "At least as good as a 320 kbps MP3.")
    elif cls == "lossless-upsampled":
        res.summary = (f"Content stops at a resampler-style wall at {khz}: lossless 44.1/48 kHz "
                       "audio upsampled to a higher rate. Fine versus 320 kbps, but not true hi-res.")
    elif cls == "high-320":
        if res.encoder_signature:
            res.summary = (f"Sharp cut-off at {khz}, where a 320 kbps MP3 cuts (a steep mastering "
                           "filter looks the same). On par with 320 kbps.")
        else:
            res.summary = f"Content reaches {khz} with no encoder cliff. On par with 320 kbps."
    elif cls == "high-256":
        res.summary = (f"Sharp cut-off at {khz}: typical of 224-256 kbps / VBR V0 encodes, slightly "
                       "below where 320 kbps encoders cut (20+ kHz). Audibly close, but not proven 320.")
    elif cls == "limited-bandwidth" and res.detection.startswith("cliff only"):
        res.summary = (f"Content stops at {khz}, but the highs just below were already extremely quiet. "
                       "Encoders drop such inaudible content at any bitrate (dark/quiet recordings do "
                       "this even at 320 kbps), so the bitrate can't be determined from the spectrum.")
    elif cls == "limited-bandwidth":
        res.summary = (f"High frequencies fade out around {khz} without the sharp cliff + silence "
                       "an encoder leaves. Likely a dark/old/lo-fi master rather than a transcode; "
                       "check the spectrogram if provenance matters.")
    else:
        above = {"digital silence above cliff": "digital silence",
                 "flat noise floor above cliff": "only a flat noise floor",
                 "only static noise (e.g. dither) above cliff": "only static noise (dither)",
                 }.get(res.detection, "nothing musical")
        res.summary = (f"Lossy encoder cut-off at {khz} with {above} above it: consistent with a "
                       f"{res.estimated_bitrate} source. Below 320 kbps quality.")

    # ---- declared-vs-measured checks ("fake" detection) ---------------
    declared = res.declared_bitrate_kbps or 0
    lossy_measured = res.encoder_signature and cls in ("high-256", "medium", "low", "very-low")
    if res.verdict in (FAIL, BORDERLINE) and lossy_measured:
        if res.codec in LOSSLESS_CODECS or res.codec.startswith("pcm_"):
            res.is_fake = True
            res.notes.append(f"FAKE LOSSLESS: {res.codec} file contains audio from a lossy "
                             f"{res.estimated_bitrate} source")
        elif declared >= 300:
            res.is_fake = True
            res.notes.append(f"FAKE BITRATE: declared {declared:.0f} kbps but audio looks like "
                             f"{res.estimated_bitrate} (transcoded / upscaled)")
    if res.codec == "mp3" and declared and res.verdict == PASS:
        if res.channels == 1 and declared >= 150:
            res.notes.append(f"Mono file: {declared:.0f} kbps mono is like {2 * declared:.0f} kbps stereo")
        elif res.channels == 1:
            res.notes.append(f"Mono file at {declared:.0f} kbps: full bandwidth, but other "
                             "compression artefacts are possible")
        elif declared < 300:
            res.notes.append(f"Declared bitrate is only {declared:.0f} kbps (VBR average?); "
                             "the spectrum shows no low-pass")
    elif res.channels == 1 and res.verdict != ERROR:
        res.notes.append("Mono file")

    if nyq < 20000:
        res.verdict = FAIL
        res.classification = "low-sample-rate"
        res.quality_label = "Sample rate too low"
        res.equivalent_mp3_kbps = equivalent_mp3_bitrate(min(cut, nyq))
        res.estimated_bitrate = "n/a"
        res.summary = (f"Sample rate {res.sample_rate} Hz can't hold anything above "
                       f"{nyq / 1000:.2f} kHz; a 320 kbps MP3 keeps up to ~20 kHz.")
    if res.sample_rate > 48000 and cls != "lossless-upsampled" and cut < 24500:
        res.notes.append(f"{res.sample_rate} Hz file has no content above {khz}: not true hi-res")
    if res.analysed_s and res.analysed_s < 10:
        res.confidence = round(res.confidence * 0.8, 2)
        res.notes.append("Very short audio: lower confidence")
    _lossless_check(res)


# ==========================================================================
# Plotting
# ==========================================================================
def save_plot(res: Result, sd: SpectralData, out_path: str) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig = render_figure(res, sd, plt.figure(figsize=(12, 7), dpi=100))
    fig.savefig(out_path)
    plt.close(fig)


def render_figure(res: Result, sd: SpectralData, fig):
    """Draw a spectrogram + averaged spectrum into a matplotlib figure."""
    fig.clear()
    gs = fig.add_gridspec(1, 2, width_ratios=[3, 1], wspace=0.05)
    ax1, ax2 = fig.add_subplot(gs[0]), fig.add_subplot(gs[1])
    f_khz = sd.freqs / 1000
    spec = sd.spectrogram
    if spec is None or len(spec) == 0:
        spec = np.array([b for b in sd.block_db if b is not None])
    vmax = float(np.percentile(spec, 99.5)) if spec.size else 0
    col_s = SPECTRO_COLUMN_SECONDS if sd.spectrogram is not None else BLOCK_SECONDS
    t_end = max(len(spec) * col_s, col_s)
    ax1.imshow(spec.T, origin="lower", aspect="auto", cmap="magma",
               extent=[0, t_end, 0, f_khz[-1]], vmin=vmax - 120, vmax=vmax)
    ax1.set_xlabel("Time (s)")
    ax1.set_ylabel("Frequency (kHz)")
    color = {"PASS": "#2ecc71", "BORDERLINE": "#f1c40f", "FAIL": "#e74c3c"}.get(res.verdict, "#3498db")
    if res.cutoff_hz:
        for ax in (ax1, ax2):
            ax.axhline(res.cutoff_hz / 1000, color=color, ls="--", lw=1.2)
    ax1.set_title(f"{Path(res.path).name}\n{res.verdict}: {res.quality_label} - "
                  f"cut-off {res.cutoff_hz / 1000 if res.cutoff_hz else 0:.1f} kHz",
                  fontsize=10)
    valid = [(b, n) for b, n in zip(sd.block_db, sd.block_frames) if b is not None]
    if valid:
        mean = sum(b * n for b, n in valid) / sum(n for _, n in valid)
        ax2.plot(mean, f_khz, lw=0.8, color="#34495e")
        ax2.set_xlim(max(mean.min(), mean.max() - 140), mean.max() + 5)
    ax2.set_ylim(0, f_khz[-1])
    ax2.set_xlabel("Level (dB)")
    ax2.yaxis.set_ticklabels([])
    ax2.grid(alpha=0.3)
    for ref in (16, 19, 20.5):
        if ref < f_khz[-1]:
            ax2.axhline(ref, color="#95a5a6", lw=0.5, ls=":")
    fig.subplots_adjust(left=0.07, right=0.98, top=0.88, bottom=0.09)
    return fig


# ==========================================================================
# Batch helpers, history, export
# ==========================================================================
def iter_audio_files(inputs: Iterable[str], recursive: bool = True) -> list:
    files = []
    for p in inputs:
        path = Path(p)
        if path.is_dir():
            it = path.rglob("*") if recursive else path.glob("*")
            files.extend(sorted(f for f in it if f.is_file() and f.suffix.lower() in AUDIO_EXTENSIONS))
        elif path.is_file():
            files.append(path)
        else:
            print(f"warning: not found: {p}", file=sys.stderr)
    return files


def default_history_path() -> Path:
    return Path(__file__).resolve().parent / "history.jsonl"


def append_history(results: Iterable[Result], path: Path) -> None:
    with open(path, "a", encoding="utf-8") as fh:
        for r in results:
            fh.write(json.dumps(asdict(r), ensure_ascii=False) + "\n")


def load_history(path: Path) -> list:
    if not path.exists():
        return []
    out = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                try:
                    out.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
    return out


CSV_FIELDS = ["path", "verdict", "classification", "quality_label", "estimated_bitrate",
              "equivalent_mp3_kbps", "cutoff_hz", "confidence", "is_fake", "encoder_signature",
              "summary", "notes", "codec", "container", "sample_rate", "channels",
              "bits_per_sample", "declared_bitrate_kbps", "duration_s", "analysed_s",
              "slice_cutoffs_hz", "cliff_drop_db", "floor_depth_db", "high_freq_energy", "detection",
              "slices_agreeing", "slices_total", "pre_cliff_db", "corr_above", "lossless_check", "effective_bits",
              "bpm", "bpm_confidence", "key", "camelot", "key_confidence", "energy", "mood",
              "loudness_lufs", "true_peak_dbtp", "plr_db", "stereo_width_pct", "phase_correlation",
              "out_of_phase_pct", "bass_pct", "mid_pct", "treble_pct",
              "error", "checked_at"]


def write_csv(results: Iterable[Result], path: str) -> None:
    with open(path, "w", newline="", encoding="utf-8-sig") as fh:
        w = csv.DictWriter(fh, fieldnames=CSV_FIELDS, extrasaction="ignore")
        w.writeheader()
        for r in results:
            w.writerow(r.to_row())


# ==========================================================================
# CLI
# ==========================================================================
COLORS = {PASS: "\033[92m", BORDERLINE: "\033[93m", FAIL: "\033[91m",
          INCONCLUSIVE: "\033[96m", ERROR: "\033[95m"}
RESET = "\033[0m"


def _fmt_result(r: Result, color: bool, verbose: bool) -> str:
    v = f"{COLORS.get(r.verdict, '')}{r.verdict:<12}{RESET}" if color else f"{r.verdict:<12}"
    name = Path(r.path).name
    if r.verdict == ERROR:
        return f"{v} {name}\n             {r.summary}"
    cut = f"{r.cutoff_hz / 1000:5.1f} kHz" if r.cutoff_hz else "    -    "
    decl = f"{r.declared_bitrate_kbps:.0f}k" if r.declared_bitrate_kbps else "-"
    lines = [f"{v} {cut}  conf {r.confidence:.2f}  {r.codec}/{r.sample_rate}Hz/{decl}  {name}",
             f"             {r.quality_label} - {r.estimated_bitrate}"
             + (f"  | lossless check: {LOSSLESS_CHECK_LABELS[r.lossless_check]}" if r.lossless_check else "")]
    info = track_info_line(r)
    if info:
        lines.append(f"             {info}")
    if verbose:
        lines.append(f"             {r.summary}")
        lines.append(f"             slices: {', '.join(f'{c / 1000:.1f}' for c in r.slice_cutoffs_hz)} kHz"
                     f" | cliff {r.cliff_drop_db} dB | floor depth {r.floor_depth_db} dB"
                     f" | {r.detection}")
    for n in r.notes:
        lines.append(f"             ! {n}")
    return "\n".join(lines)


def fmt_bpm(bpm: Optional[float]) -> str:
    """128.02 -> "128", 118.47 -> "118.5"."""
    if bpm is None:
        return ""
    return f"{round(bpm):.0f}" if abs(bpm - round(bpm)) < 0.15 else f"{bpm:.1f}"


def compatible_keys(code: str) -> list:
    """Camelot codes that mix with code: itself, one step either way, the relative major/minor."""
    if not code or code[-1] not in "AB" or not code[:-1].isdigit():
        return []
    n, letter = int(code[:-1]), code[-1]
    return [code, f"{(n - 2) % 12 + 1}{letter}", f"{n % 12 + 1}{letter}", f"{n}{'B' if letter == 'A' else 'A'}"]


def track_info_line(r: Result) -> str:
    parts = []
    if r.bpm is not None:
        parts.append(f"{fmt_bpm(r.bpm)} BPM")
    if r.key:
        parts.append(f"{r.key} ({r.camelot})")
    if r.energy is not None:
        parts.append(f"energy {r.energy}/10, {r.mood.lower()}")
    if r.loudness_lufs is not None:
        parts.append(f"{r.loudness_lufs} LUFS")
    if r.true_peak_dbtp is not None:
        parts.append(f"true peak {r.true_peak_dbtp} dBTP")
    return " | ".join(parts)


def _enable_ansi() -> bool:
    if not sys.stdout.isatty():
        return False
    if os.name == "nt":
        try:
            import ctypes
            k = ctypes.windll.kernel32
            h = k.GetStdHandle(-11)
            mode = ctypes.c_uint32()
            k.GetConsoleMode(h, ctypes.byref(mode))
            k.SetConsoleMode(h, mode.value | 0x0004)
        except Exception:  # noqa: BLE001
            return False
    return True


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description="Check whether audio files really are at least 320 kbps MP3 quality "
                    "(detects transcodes, fake 320s and fake lossless).")
    ap.add_argument("inputs", nargs="*", help="audio files and/or folders")
    ap.add_argument("--gui", action="store_true", help="open the graphical interface")
    ap.add_argument("--no-recursive", action="store_true", help="don't descend into sub-folders")
    ap.add_argument("--min-cutoff", type=float, default=DEFAULT_MIN_CUTOFF_HZ,
                    help=f"cut-off (Hz) required for a PASS (default {DEFAULT_MIN_CUTOFF_HZ:.0f})")
    ap.add_argument("--max-seconds", type=float, default=None,
                    help="only analyse the first N seconds of each file (faster)")
    ap.add_argument("-j", "--jobs", type=int, default=max(1, min(4, (os.cpu_count() or 2) // 2)),
                    help="files analysed in parallel")
    ap.add_argument("--csv", metavar="FILE", help="export results to CSV")
    ap.add_argument("--json", metavar="FILE", help="export results to JSON")
    ap.add_argument("--no-track-info", action="store_true",
                    help="skip tempo, key, energy and loudness (quality check only, faster)")
    ap.add_argument("--plot", metavar="DIR", help="save a spectrogram PNG per file into DIR")
    ap.add_argument("-v", "--verbose", action="store_true", help="show detailed reasoning")
    ap.add_argument("-q", "--quiet", action="store_true", help="only print the final summary")
    ap.add_argument("--no-color", action="store_true")
    ap.add_argument("--no-history", action="store_true", help="don't record results in history")
    ap.add_argument("--history-file", default=None, help="history file (JSON lines)")
    ap.add_argument("--show-history", nargs="?", const=50, type=int, metavar="N",
                    help="print the last N history entries and exit")
    ap.add_argument("--version", action="version", version=__version__)
    args = ap.parse_args(argv)
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")   # odd file names on legacy consoles
        except (AttributeError, ValueError):
            pass

    history = Path(args.history_file) if args.history_file else default_history_path()

    if args.gui or (not args.inputs and args.show_history is None):
        if not args.inputs and not args.gui:
            ap.print_help()
            return 0
        from aqc_gui import run_gui
        run_gui(args.inputs, history_path=history, min_cutoff=args.min_cutoff)
        return 0

    if args.show_history is not None:
        rows = load_history(history)[-args.show_history:]
        for r in rows:
            cut = f"{(r.get('cutoff_hz') or 0) / 1000:5.1f} kHz"
            print(f"{r.get('checked_at', ''):19}  {r.get('verdict', ''):<12} {cut}  {r.get('path', '')}")
        if not rows:
            print(f"(no history in {history})")
        return 0

    try:
        _require_tool("ffmpeg")
        _require_tool("ffprobe")
    except RuntimeError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    files = iter_audio_files(args.inputs, recursive=not args.no_recursive)
    if not files:
        print("No audio files found.", file=sys.stderr)
        return 2

    color = _enable_ansi() and not args.no_color
    if args.plot:
        os.makedirs(args.plot, exist_ok=True)

    def work(f):
        res, sd = analyse_file(str(f), args.min_cutoff, args.max_seconds, keep_spectrogram=bool(args.plot),
                               track_info=not args.no_track_info)
        if args.plot and sd is not None and res.verdict != ERROR:
            try:
                save_plot(res, sd, os.path.join(args.plot, Path(f).stem + ".png"))
            except Exception as exc:  # noqa: BLE001
                res.notes.append(f"plot failed: {exc}")
        return res

    results = []
    with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        for res in pool.map(work, files):
            results.append(res)
            if not args.quiet:
                print(_fmt_result(res, color, args.verbose), flush=True)

    counts = {k: sum(r.verdict == k for r in results) for k in (PASS, BORDERLINE, FAIL, INCONCLUSIVE, ERROR)}
    fakes = sum(r.is_fake for r in results)
    print("\n" + "  ".join(f"{k}: {v}" for k, v in counts.items()) + f"  (fake/mislabelled: {fakes})")

    if args.csv:
        write_csv(results, args.csv)
        print(f"CSV written to {args.csv}")
    if args.json:
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump([asdict(r) for r in results], fh, indent=2, ensure_ascii=False)
        print(f"JSON written to {args.json}")
    if not args.no_history:
        try:
            append_history(results, history)
        except OSError as exc:
            print(f"warning: could not write history: {exc}", file=sys.stderr)

    if counts[ERROR] and counts[ERROR] == len(results):
        return 2
    return 1 if (counts[FAIL] or counts[BORDERLINE]) else 0


if __name__ == "__main__":
    sys.exit(main())
