"""Track features: tempo, key (Camelot), energy and mood, and a mix report
(loudness, true peak, stereo image, frequency balance).

Everything is computed while the audio streams through compute_spectra(): feed() takes the
same float32 blocks, finish() returns a dict of Result fields.

web/features.js is a line-by-line port of this file. Change both together and run
`node web/test.mjs <folder>`.
"""
from __future__ import annotations

import math
from typing import Optional

import numpy as np

# ---- tempo and key ----------------------------------------------------------
ANALYSIS_RATE = 11025         # tempo and key use a mono copy decimated to about this rate
DECIM_TAPS_PER_STEP = 16      # low-pass taps per decimation step
MAX_TONAL_SECONDS = 600.0     # tempo and key look at the first 10 minutes at most
MIN_TONAL_SECONDS = 10.0      # shorter files get no tempo or key
ONSET_FFT = 1024
ONSET_HOP = 128
ONSET_DETREND_SECONDS = 0.4   # half-width of the moving mean removed from the onset curve
BPM_MIN = 60.0
BPM_MAX = 200.0
BPM_STEPS_PER_BPM = 20        # candidate tempi every 0.05 BPM
BPM_BEATS = 8                 # beat multiples summed for each candidate tempo
BPM_PRIOR_CENTRE = 120.0      # gentle preference for tempi around here ...
BPM_PRIOR_OCTAVES = 1.0       # ... with this spread (log2), against half/double-tempo errors
BPM_DOUBLE_RATIO = 0.8        # off-beats this strong compared with the beats: take double the tempo
PULSE_NOISE = 0.3             # beat-comb level of steady noise (no beat) ...
PULSE_RANGE = 0.4             # ... and the rise above it that counts as a clear beat
BPM_MIN_CONFIDENCE = 0.1      # below this there is no usable beat: no tempo is reported
KEY_MIN_CONFIDENCE = 0.45     # below this the music has no clear key: none is reported
CHROMA_FFT = 8192
CHROMA_HOP = 4096
CHROMA_MIN_HZ = 55.0
CHROMA_MAX_HZ = 2000.0
CHROMA_SILENCE_RMS = 10 ** (-50 / 20)
NOTE_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
# Krumhansl-Kessler key profiles, tonic first
KEY_PROFILE_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
KEY_PROFILE_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]

# ---- loudness and mix -------------------------------------------------------
SEGMENT_SECONDS = 0.1         # BS.1770: 400 ms blocks with 75 % overlap = 4 segments of 100 ms
GATE_ABSOLUTE_LUFS = -70.0
GATE_RELATIVE_LU = -10.0
TP_PHASES = 4                 # true peak: 4x oversampling ...
TP_TAPS = 16                  # ... with a 16-tap windowed-sinc interpolator per phase
STEREO_MIN_MS = 10 ** (-50 / 10)  # 400 ms blocks quieter than -50 dBFS are left out of the stereo stats
BALANCE_EDGES_HZ = (20.0, 250.0, 4000.0)  # bass 20-250 Hz, mids 250-4000 Hz, highs above


def k_weighting_power(freqs: np.ndarray, sr: float) -> np.ndarray:
    """|H(f)|^2 of the BS.1770 K-weighting filter (shelf + high-pass, as libebur128 designs them)."""
    f0, gain, q = 1681.974450955533, 3.999843853973347, 0.7071752369554196
    k = math.tan(math.pi * f0 / sr)
    vh = 10.0 ** (gain / 20.0)
    vb = vh ** 0.4996667741545416
    a0 = 1.0 + k / q + k * k
    shelf_b = [(vh + vb * k / q + k * k) / a0, 2.0 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0]
    shelf_a = [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0]
    f0, q = 38.13547087602444, 0.5003270373238773
    k = math.tan(math.pi * f0 / sr)
    a0 = 1.0 + k / q + k * k
    hp_b = [1.0, -2.0, 1.0]
    hp_a = [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0]
    w = 2.0 * math.pi * freqs / sr
    return _biquad_power(shelf_b, shelf_a, w) * _biquad_power(hp_b, hp_a, w)


def _biquad_power(b, a, w: np.ndarray) -> np.ndarray:
    c1, s1, c2, s2 = np.cos(w), np.sin(w), np.cos(2 * w), np.sin(2 * w)
    nr, ni = b[0] + b[1] * c1 + b[2] * c2, -(b[1] * s1 + b[2] * s2)
    dr, di = a[0] + a[1] * c1 + a[2] * c2, -(a[1] * s1 + a[2] * s2)
    return (nr * nr + ni * ni) / (dr * dr + di * di)


def true_peak_kernels() -> np.ndarray:
    """Interpolation kernels, one row per phase: value at i + p/4 = sum_t x[i - 7 + t] * k[p, t]."""
    half = TP_TAPS // 2
    out = np.zeros((TP_PHASES, TP_TAPS))
    for p in range(TP_PHASES):
        for t in range(TP_TAPS):
            u = p / TP_PHASES - (t - (half - 1))
            win = 0.5 + 0.5 * math.cos(math.pi * u / half) if abs(u) < half else 0.0
            out[p, t] = (1.0 if u == 0 else math.sin(math.pi * u) / (math.pi * u)) * win
    return out


def decimation_filter(d: int) -> np.ndarray:
    if d <= 1:
        return np.ones(1)
    m = DECIM_TAPS_PER_STEP * d + 1
    fc = 0.45 / d
    h = np.zeros(m)
    for k in range(m):
        x = 2.0 * fc * (k - (m - 1) / 2)
        s = 1.0 if x == 0 else math.sin(math.pi * x) / (math.pi * x)
        h[k] = 2.0 * fc * s * (0.5 - 0.5 * math.cos(2.0 * math.pi * k / (m - 1)))
    return h / h.sum()


def camelot(pc: int, minor: bool) -> str:
    """Camelot wheel code: 8B = C major, 8A = A minor."""
    major_pc = (pc + 3) % 12 if minor else pc
    return f"{(7 * major_pc + 7) % 12 + 1}{'A' if minor else 'B'}"


def _hann(n: int) -> np.ndarray:
    return 0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(n) / n)


def _pearson(a: np.ndarray, b: np.ndarray) -> float:
    a, b = a - a.mean(), b - b.mean()
    den = math.sqrt(float(np.dot(a, a)) * float(np.dot(b, b)))
    return float(np.dot(a, b)) / den if den > 0 else 0.0


def _clip01(x: float) -> float:
    return min(1.0, max(0.0, x))


class TrackFeatures:
    def __init__(self, sample_rate: int, channels: int):
        self.sr = sample_rate
        self.ch = channels
        # decimated mono for tempo and key
        self.d = max(1, sample_rate // ANALYSIS_RATE)
        self.fs = sample_rate / self.d
        self.h = decimation_filter(self.d)
        self.dbuf = np.zeros(0)
        self.dpos = 0                  # absolute sample index of dbuf[0]
        self.dnext = 0                 # next decimated output index
        self.dmax = int(MAX_TONAL_SECONDS * self.fs)
        self.dparts = []
        self.dlen = 0
        # 100 ms segments for loudness, balance and stereo
        self.seg = int(round(SEGMENT_SECONDS * sample_rate))
        n = 1
        while n < self.seg:            # zero-padded: the K-filter's response dies out well within the padding
            n *= 2
        self.nfft = n
        freqs = np.arange(n // 2 + 1) * (sample_rate / n)
        fold = np.full(n // 2 + 1, 2.0)
        fold[0] = 1.0
        fold[-1] = 1.0
        self.kw = k_weighting_power(freqs, sample_rate) * fold / n
        e = BALANCE_EDGES_HZ
        self.band_w = np.stack([fold / n * ((freqs >= lo) & (freqs < hi)) for lo, hi in
                                ((e[0], e[1]), (e[1], e[2]), (e[2], sample_rate))], axis=1)
        self.sbuf = np.zeros((0, channels))
        self.z = []                    # K-weighted mean square per segment (channels summed)
        self.lr = []                   # per segment: [LL, RR, LR] sums
        self.bands = np.zeros(3)
        # true peak
        self.tpk = true_peak_kernels()
        self.tp_gain = float(np.abs(self.tpk).sum(axis=1).max())
        self.tp_hist = np.zeros((TP_TAPS - 1, channels))
        self.tp = 0.0

    # ------------------------------------------------------------------ feeding
    def feed(self, data: np.ndarray) -> None:
        """data: float32 array (frames, channels)."""
        x = data.astype(np.float64)
        self._feed_true_peak(x)
        self._feed_segments(x)
        if self.dlen < self.dmax:
            self._feed_decimate(x.mean(axis=1))

    def _feed_true_peak(self, x: np.ndarray) -> None:
        buf = np.concatenate([self.tp_hist, x])
        if np.abs(buf).max() * self.tp_gain > self.tp:
            for c in range(self.ch):
                col = buf[:, c]
                if len(col) < TP_TAPS:
                    continue
                best = float(np.abs(col[TP_TAPS // 2 - 1:len(col) - TP_TAPS // 2]).max())
                for p in range(1, TP_PHASES):
                    best = max(best, float(np.abs(np.correlate(col, self.tpk[p], "valid")).max()))
                self.tp = max(self.tp, best)
        self.tp_hist = buf[len(buf) - (TP_TAPS - 1):]

    def _feed_segments(self, x: np.ndarray) -> None:
        buf = np.concatenate([self.sbuf, x]) if len(self.sbuf) else x
        n = len(buf) // self.seg
        if n:
            segs = buf[:n * self.seg].reshape(n, self.seg, self.ch)
            spec = np.fft.rfft(segs, n=self.nfft, axis=1)
            power = (spec.real ** 2 + spec.imag ** 2).sum(axis=2)    # (n, bins), channels summed
            self.z.extend(power @ self.kw / self.seg)
            self.bands += (power @ self.band_w).sum(axis=0)
            if self.ch >= 2:
                left, right = segs[:, :, 0], segs[:, :, 1]
                self.lr.extend(np.stack([(left * left).sum(axis=1), (right * right).sum(axis=1),
                                         (left * right).sum(axis=1)], axis=1))
        self.sbuf = buf[n * self.seg:].copy()

    def _feed_decimate(self, mono: np.ndarray) -> None:
        buf = np.concatenate([self.dbuf, mono])
        m = len(self.h)
        last = (self.dpos + len(buf) - m) // self.d    # last output whose window is complete
        if last >= self.dnext:
            start = self.dnext * self.d - self.dpos
            win = np.lib.stride_tricks.sliding_window_view(buf, m)
            y = win[start:start + (last - self.dnext) * self.d + 1:self.d] @ self.h
            y = y[:self.dmax - self.dlen]
            self.dparts.append(y)
            self.dlen += len(y)
            self.dnext = last + 1
        drop = self.dnext * self.d - self.dpos
        self.dbuf = buf[drop:].copy()
        self.dpos += drop

    # ------------------------------------------------------------------ results
    def finish(self) -> dict:
        self._feed_true_peak(np.zeros((TP_TAPS // 2, self.ch)))
        out = {}
        out.update(self._loudness())
        out.update(self._stereo())
        total = float(self.bands.sum())
        shares = [b / total if total > 0 else 0.0 for b in self.bands]
        out["bass_pct"], out["mid_pct"], out["treble_pct"] = (
            [round(100 * s, 1) for s in shares] if total > 0 else [None, None, None])
        y = np.concatenate(self.dparts) if self.dparts else np.zeros(0)
        tonal = len(y) >= MIN_TONAL_SECONDS * self.fs
        tempo = self._tempo(y) if tonal else None
        key = self._key(y) if tonal else None
        out["bpm_confidence"] = round(tempo["confidence"], 2) if tempo else None
        out["key_confidence"] = round(key["confidence"], 2) if key else None
        if tempo and tempo["confidence"] < BPM_MIN_CONFIDENCE:
            tempo = None
        if key and key["confidence"] < KEY_MIN_CONFIDENCE:
            key = None
        out["bpm"] = round(tempo["bpm"], 2) if tempo else None
        out["key"] = key["name"] if key else ""
        out["camelot"] = key["camelot"] if key else ""
        out.update(self._energy_mood(out, tempo, key, shares if total > 0 else None))
        return out

    def _loudness(self) -> dict:
        z = np.asarray(self.z, dtype=np.float64)
        tp_db = round(20 * math.log10(self.tp), 1) if self.tp > 0 else None
        res = {"loudness_lufs": None, "true_peak_dbtp": tp_db, "plr_db": None}
        if len(z) < 4:
            return res
        blocks = (z[:-3] + z[1:-2] + z[2:-1] + z[3:]) / 4.0
        with np.errstate(divide="ignore"):
            lk = -0.691 + 10.0 * np.log10(blocks)
        gated = blocks[lk > GATE_ABSOLUTE_LUFS]
        if not len(gated):
            return res
        rel = -0.691 + 10.0 * math.log10(float(gated.mean())) + GATE_RELATIVE_LU
        gated = blocks[(lk > GATE_ABSOLUTE_LUFS) & (lk > rel)]
        lufs = -0.691 + 10.0 * math.log10(float(gated.mean()))
        res["loudness_lufs"] = round(lufs, 1)
        if tp_db is not None:
            res["plr_db"] = round(20 * math.log10(self.tp) - lufs, 1)
        return res

    def _stereo(self) -> dict:
        res = {"stereo_width_pct": None, "phase_correlation": None, "out_of_phase_pct": None}
        if self.ch < 2 or len(self.lr) < 4:
            return res
        s = np.asarray(self.lr, dtype=np.float64)
        b = s[:-3] + s[1:-2] + s[2:-1] + s[3:]                   # 400 ms blocks
        loud = (b[:, 0] + b[:, 1]) / (8 * self.seg) >= STEREO_MIN_MS
        if not loud.any():
            return res
        b = b[loud]
        ll, rr, lr = float(b[:, 0].sum()), float(b[:, 1].sum()), float(b[:, 2].sum())
        res["stereo_width_pct"] = round(100.0 * (ll + rr - 2 * lr) / (2 * (ll + rr)), 1)
        res["phase_correlation"] = round(lr / math.sqrt(ll * rr), 2) if ll * rr > 0 else None
        res["out_of_phase_pct"] = round(100.0 * float((b[:, 2] < 0).sum()) / len(b), 1)   # blocks with L/R correlation < 0
        return res

    def _tempo(self, y: np.ndarray) -> Optional[dict]:
        fr = self.fs / ONSET_HOP
        n_frames = (len(y) - ONSET_FFT) // ONSET_HOP + 1
        if n_frames < 2:
            return None
        win = _hann(ONSET_FFT)
        wsum = float(win.sum())
        frames = np.lib.stride_tricks.sliding_window_view(y, ONSET_FFT)[::ONSET_HOP][:n_frames]
        flux = np.zeros(n_frames)
        prev = None
        for s in range(0, n_frames, 2048):
            mag = np.abs(np.fft.rfft(frames[s:s + 2048] * win, axis=1))[:, 1:]
            logm = np.log1p(1000.0 * mag / wsum)
            full = logm if prev is None else np.concatenate([prev[None, :], logm])
            diff = np.maximum(full[1:] - full[:-1], 0.0).sum(axis=1)   # spectral flux
            end = s + len(logm)
            flux[end - len(diff):end] = diff
            prev = logm[-1]
        w = int(round(ONSET_DETREND_SECONDS * fr))
        cs = np.concatenate([[0.0], np.cumsum(flux)])
        idx = np.arange(n_frames)
        lo, hi = np.maximum(idx - w, 0), np.minimum(idx + w + 1, n_frames)
        onset = np.maximum(flux - (cs[hi] - cs[lo]) / (hi - lo), 0.0)
        max_lag = int(math.ceil(BPM_BEATS * fr * 60.0 / BPM_MIN)) + 1
        if n_frames <= max_lag + 1:
            return None
        acf = np.array([float(np.dot(onset[:n_frames - lag], onset[lag:])) for lag in range(max_lag + 1)])
        if acf[0] <= 0:
            return None
        acf /= acf[0]

        def at(lag: float) -> float:
            k = int(lag)
            return acf[k] + (acf[k + 1] - acf[k]) * (lag - k)

        steps = int(round((BPM_MAX - BPM_MIN) * BPM_STEPS_PER_BPM))
        bpms = [(BPM_MIN * BPM_STEPS_PER_BPM + i) / BPM_STEPS_PER_BPM for i in range(steps + 1)]
        comb, off = [], []
        for bpm in bpms:
            period = 60.0 * fr / bpm
            c = o = 0.0
            for k in range(1, BPM_BEATS + 1):
                c += at(k * period)
                o += at((k - 0.5) * period)        # half-way between the beats
            comb.append(c / BPM_BEATS)
            off.append(o / BPM_BEATS)
        best, best_score = 0, -1.0
        for i, bpm in enumerate(bpms):
            score = comb[i] * math.exp(-0.5 * (math.log2(bpm / BPM_PRIOR_CENTRE) / BPM_PRIOR_OCTAVES) ** 2)
            if score > best_score:
                best, best_score = i, score
        # the off-beats are as strong as the beats: the real tempo is probably double
        dbl = int(round((2 * bpms[best] - BPM_MIN) * BPM_STEPS_PER_BPM))
        if dbl + BPM_STEPS_PER_BPM <= steps and off[best] >= BPM_DOUBLE_RATIO * comb[best]:
            lo = dbl - BPM_STEPS_PER_BPM
            best = lo
            for i in range(lo, dbl + BPM_STEPS_PER_BPM + 1):
                if comb[i] > comb[best]:
                    best = i
        pulse = _clip01((comb[best] - PULSE_NOISE) / PULSE_RANGE)
        # refine: fit the period to the (parabolic) peaks of the autocorrelation at each beat multiple
        period = 60.0 * fr / bpms[best]
        num = den = 0.0
        for k in range(1, BPM_BEATS + 1):
            j = int(round(k * period))
            if j + 3 > max_lag:
                break
            m = j - 2
            for q in range(j - 1, j + 3):
                if acf[q] > acf[m]:
                    m = q
            a, b, c = acf[m - 1], acf[m], acf[m + 1]
            curve = a - 2.0 * b + c
            lag = m + (0.5 * (a - c) / curve if curve < 0 else 0.0)
            num += k * lag
            den += k * k
        bpm = bpms[best]
        if den > 0:
            refined = 60.0 * fr / (num / den)
            if abs(refined - bpm) <= 0.5:
                bpm = refined
        return {"bpm": bpm, "confidence": pulse, "pulse": pulse}

    def _key(self, y: np.ndarray) -> Optional[dict]:
        n_frames = (len(y) - CHROMA_FFT) // CHROMA_HOP + 1
        if n_frames < 1:
            return None
        win = _hann(CHROMA_FFT)
        freqs = np.arange(CHROMA_FFT // 2 + 1) * (self.fs / CHROMA_FFT)
        sel = np.nonzero((freqs >= CHROMA_MIN_HZ) & (freqs <= CHROMA_MAX_HZ))[0]
        pcs = np.mod(np.rint(12.0 * np.log2(freqs[sel] / 440.0)).astype(np.int64) + 9, 12)
        frames = np.lib.stride_tricks.sliding_window_view(y, CHROMA_FFT)[::CHROMA_HOP][:n_frames]
        chroma = np.zeros(12)
        for s in range(0, n_frames, 256):
            fr = frames[s:s + 256]
            rms = np.sqrt(np.mean(fr * fr, axis=1))
            mag = np.abs(np.fft.rfft(fr * win, axis=1))
            m, ml, mr = mag[:, sel], mag[:, sel - 1], mag[:, sel + 1]
            peaks = np.where((m > ml) & (m >= mr), m, 0.0)
            for f in range(len(fr)):
                if rms[f] < CHROMA_SILENCE_RMS:
                    continue
                c = np.bincount(pcs, weights=peaks[f], minlength=12)
                top = c.max()
                if top > 0:
                    chroma += c / top
        if chroma.max() <= 0:
            return None
        scores = []
        for minor in (False, True):
            prof = np.asarray(KEY_PROFILE_MINOR if minor else KEY_PROFILE_MAJOR)
            for tonic in range(12):
                scores.append((_pearson(chroma, np.roll(prof, tonic)), tonic, minor))
        scores.sort(key=lambda s: -s[0])
        r, tonic, minor = scores[0]
        return {"name": f"{NOTE_NAMES[tonic]} {'minor' if minor else 'major'}",
                "camelot": camelot(tonic, minor), "confidence": _clip01(r), "minor": minor}

    def _energy_mood(self, out: dict, tempo, key, shares) -> dict:
        if out["loudness_lufs"] is None:
            return {"energy": None, "mood": ""}
        loud = _clip01((out["loudness_lufs"] + 30.0) / 22.0)
        bright = _clip01((10.0 * math.log10(max(shares[2], 1e-6)) + 25.0) / 15.0) if shares else 0.0
        pace = _clip01((tempo["bpm"] - 70.0) / 100.0) if tempo else 0.0
        pulse = tempo["pulse"] if tempo else 0.0
        arousal = 0.45 * loud + 0.2 * bright + 0.2 * pulse + 0.15 * pace
        mode = (0.0 if key["minor"] else 1.0) if key else 0.5
        valence = 0.45 * mode + 0.3 * bright + 0.25 * pace
        energy = 1 + int(round(9.0 * arousal))
        if arousal >= 0.5:
            mood = "Happy" if valence >= 0.5 else "Aggressive"
        else:
            mood = "Relaxed" if valence >= 0.5 else "Sad"
        return {"energy": energy, "mood": mood}
