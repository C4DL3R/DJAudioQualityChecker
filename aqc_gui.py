"""Tkinter GUI for the Audio Quality Checker.

Start with:  python aqc_gui.py   (or: python audio_quality_checker.py --gui)
"""
from __future__ import annotations

import os
import queue
import sys
import threading
from pathlib import Path
from tkinter import filedialog, messagebox, ttk
import tkinter as tk

import audio_quality_checker as aqc

VERDICT_COLORS = {
    aqc.PASS: "#c8f7d4", aqc.BORDERLINE: "#fff3b0", aqc.FAIL: "#ffc9c9",
    aqc.INCONCLUSIVE: "#cfe9ff", aqc.ERROR: "#e8d4f7", "queued": "#ffffff", "analysing": "#eeeeee",
}
COLUMNS = [
    ("file", "File", 260), ("verdict", "Verdict", 95), ("quality", "Quality", 230),
    ("bitrate", "Estimated source", 210), ("cutoff", "Cut-off", 70), ("mp3", "≈ MP3", 60),
    ("conf", "Confidence", 75), ("bpm", "BPM", 55), ("key", "Key", 75), ("lufs", "LUFS", 55),
    ("format", "Format", 150), ("flag", "Flag", 110),
]


class App:
    def __init__(self, root: tk.Tk, history_path: Path, min_cutoff: float):
        self.root = root
        self.history_path = history_path
        self.items: dict = {}          # tree iid -> {"path", "result", "sd"}
        self.queue: "queue.Queue" = queue.Queue()
        self.worker: threading.Thread | None = None
        self.stop_flag = threading.Event()

        root.title(f"Audio Quality Checker {aqc.__version__} - is it really 320 kbps?")
        root.geometry("1280x820")
        root.minsize(900, 600)

        # ---- toolbar ----------------------------------------------------
        bar = ttk.Frame(root, padding=(8, 6))
        bar.pack(fill="x")
        ttk.Button(bar, text="Add files…", command=self.add_files).pack(side="left")
        ttk.Button(bar, text="Add folder…", command=self.add_folder).pack(side="left", padx=4)
        ttk.Button(bar, text="Clear", command=self.clear).pack(side="left")
        ttk.Separator(bar, orient="vertical").pack(side="left", fill="y", padx=8)
        self.btn_run = ttk.Button(bar, text="▶ Analyse", command=self.start)
        self.btn_run.pack(side="left")
        self.btn_stop = ttk.Button(bar, text="■ Stop", command=self.stop, state="disabled")
        self.btn_stop.pack(side="left", padx=4)
        ttk.Separator(bar, orient="vertical").pack(side="left", fill="y", padx=8)
        ttk.Button(bar, text="Export CSV…", command=self.export_csv).pack(side="left")
        ttk.Button(bar, text="History…", command=self.show_history).pack(side="left", padx=4)

        ttk.Label(bar, text="Pass cut-off (kHz):").pack(side="right")
        self.min_cutoff = tk.StringVar(value=f"{min_cutoff / 1000:.1f}")
        ttk.Spinbox(bar, from_=15.0, to=22.0, increment=0.1, width=6,
                    textvariable=self.min_cutoff).pack(side="right", padx=(4, 12))
        self.quick = tk.BooleanVar(value=False)
        ttk.Checkbutton(bar, text="Quick (first 90 s)", variable=self.quick).pack(side="right", padx=8)

        # ---- panes ------------------------------------------------------
        panes = ttk.PanedWindow(root, orient="vertical")
        panes.pack(fill="both", expand=True, padx=8)

        top = ttk.Frame(panes)
        self.tree = ttk.Treeview(top, columns=[c[0] for c in COLUMNS], show="headings",
                                 selectmode="extended")
        for key, title, width in COLUMNS:
            self.tree.heading(key, text=title, command=lambda k=key: self.sort_by(k))
            self.tree.column(key, width=width, anchor="w", stretch=key in ("file", "quality"))
        for v, col in VERDICT_COLORS.items():
            self.tree.tag_configure(v, background=col)
        sb = ttk.Scrollbar(top, orient="vertical", command=self.tree.yview)
        self.tree.configure(yscrollcommand=sb.set)
        self.tree.pack(side="left", fill="both", expand=True)
        sb.pack(side="right", fill="y")
        self.tree.bind("<<TreeviewSelect>>", lambda e: self.show_selected())
        self.tree.bind("<Delete>", lambda e: self.remove_selected())
        panes.add(top, weight=2)

        bottom = ttk.Frame(panes)
        self.details = tk.Text(bottom, width=52, wrap="word", relief="flat",
                               background=root.cget("background"), font=("Segoe UI", 10))
        self.details.pack(side="left", fill="y")
        self.details.tag_configure("h", font=("Segoe UI", 13, "bold"))
        self.details.tag_configure("b", font=("Segoe UI", 10, "bold"))
        self.details.tag_configure("warn", foreground="#b00020", font=("Segoe UI", 10, "bold"))
        self.plot_frame = ttk.Frame(bottom)
        self.plot_frame.pack(side="left", fill="both", expand=True)
        panes.add(bottom, weight=3)
        self._init_plot()

        # ---- status bar -------------------------------------------------
        status = ttk.Frame(root, padding=(8, 4))
        status.pack(fill="x")
        self.status = tk.StringVar(value="Add audio files or a folder, then press Analyse.")
        ttk.Label(status, textvariable=self.status).pack(side="left")
        self.progress = ttk.Progressbar(status, length=260, mode="determinate")
        self.progress.pack(side="right")

        self._enable_drop()
        self._set_details_text([("Drop files or folders here, or use “Add files…”.\n\n", ""),
                                ("What the verdicts mean\n", "b"),
                                ("PASS – at least 320 kbps MP3 quality (or lossless)\n"
                                 "BORDERLINE – 224-256 kbps / V0 class: close, but below 320\n"
                                 "FAIL – lossy cut-off well below 320 kbps, or too-low sample rate\n"
                                 "INCONCLUSIVE – highs fade out without an encoder signature "
                                 "(dark/old master?), or silent\n\n", ""),
                                ("Flag “FAKE” = the file claims 320 kbps or lossless but the audio "
                                 "came from a lower-quality lossy source.", "")])
        root.after(100, self._poll)

    # ------------------------------------------------------------------ plot
    def _init_plot(self):
        try:
            import matplotlib
            matplotlib.use("TkAgg")
            from matplotlib.backends.backend_tkagg import FigureCanvasTkAgg
            from matplotlib.figure import Figure
            self.fig = Figure(figsize=(8, 4), dpi=90)
            self.canvas = FigureCanvasTkAgg(self.fig, master=self.plot_frame)
            self.canvas.get_tk_widget().pack(fill="both", expand=True)
        except Exception as exc:  # noqa: BLE001
            self.fig = None
            ttk.Label(self.plot_frame, text=f"Spectrogram unavailable (matplotlib missing?): {exc}").pack()

    # ------------------------------------------------------------- drag&drop
    def _enable_drop(self):
        try:
            from tkinterdnd2 import DND_FILES  # optional dependency
            self.root.drop_target_register(DND_FILES)
            self.root.dnd_bind("<<Drop>>", lambda e: self.add_paths(self.root.tk.splitlist(e.data)))
        except Exception:  # noqa: BLE001
            pass

    # ------------------------------------------------------------ file list
    def add_files(self):
        exts = " ".join(f"*{e}" for e in sorted(aqc.AUDIO_EXTENSIONS))
        paths = filedialog.askopenfilenames(title="Choose audio files",
                                            filetypes=[("Audio files", exts), ("All files", "*.*")])
        self.add_paths(paths)

    def add_folder(self):
        d = filedialog.askdirectory(title="Choose a folder (sub-folders included)")
        if d:
            self.add_paths([d])

    def add_paths(self, paths):
        known = {v["path"] for v in self.items.values()}
        added = 0
        for f in aqc.iter_audio_files(paths):
            p = str(f)
            if p in known:
                continue
            iid = self.tree.insert("", "end", values=(Path(p).name, "queued") + ("",) * (len(COLUMNS) - 2),
                                   tags=("queued",))
            self.items[iid] = {"path": p, "result": None, "sd": None}
            known.add(p)
            added += 1
        self.status.set(f"{len(self.items)} file(s) in list ({added} added).")

    def clear(self):
        if self.worker and self.worker.is_alive():
            return
        self.tree.delete(*self.tree.get_children())
        self.items.clear()
        self._set_details_text([])
        if self.fig:
            self.fig.clear()
            self.canvas.draw_idle()

    def remove_selected(self):
        if self.worker and self.worker.is_alive():
            return
        for iid in self.tree.selection():
            self.tree.delete(iid)
            self.items.pop(iid, None)

    def sort_by(self, key):
        rows = [(self.tree.set(i, key), i) for i in self.tree.get_children("")]
        def k(v):
            try:
                return (0, float(v[0].split()[0]))
            except (ValueError, IndexError):
                return (1, v[0].lower())
        reverse = getattr(self, "_sort_rev", {}).get(key, False)
        rows.sort(key=k, reverse=reverse)
        for idx, (_, i) in enumerate(rows):
            self.tree.move(i, "", idx)
        self._sort_rev = {key: not reverse}

    # ------------------------------------------------------------- analysis
    def start(self):
        if self.worker and self.worker.is_alive():
            return
        todo = [iid for iid in self.tree.get_children() if self.items[iid]["result"] is None]
        if not todo:
            todo = list(self.tree.get_children())     # re-analyse everything
        if not todo:
            self.status.set("Nothing to analyse - add files first.")
            return
        try:
            min_cut = float(self.min_cutoff.get().replace(",", ".")) * 1000
        except ValueError:
            messagebox.showerror("Invalid value", "Pass cut-off must be a number in kHz, e.g. 20.0")
            return
        try:
            aqc._require_tool("ffmpeg")
            aqc._require_tool("ffprobe")
        except RuntimeError as exc:
            messagebox.showerror("FFmpeg missing", str(exc))
            return
        self.stop_flag.clear()
        self.btn_run.configure(state="disabled")
        self.btn_stop.configure(state="normal")
        max_s = 90.0 if self.quick.get() else None
        self.worker = threading.Thread(target=self._work, args=(todo, min_cut, max_s), daemon=True)
        self.worker.start()

    def stop(self):
        self.stop_flag.set()
        self.status.set("Stopping…")

    def _work(self, todo, min_cut, max_s):
        done = []
        for n, iid in enumerate(todo):
            if self.stop_flag.is_set():
                break
            path = self.items[iid]["path"]
            self.queue.put(("start", iid, n, len(todo)))

            def prog(frac, n=n):
                self.queue.put(("progress", (n + frac) / len(todo)))

            res, sd = aqc.analyse_file(path, min_cut, max_s, keep_spectrogram=True,
                                       progress=prog, cancel=self.stop_flag.is_set)
            if res.error == "cancelled":
                self.queue.put(("cancelled", iid))
                break
            if sd is not None:      # keep only what the plot needs
                sd.frame_bands = sd.frame_bands[:0]
                sd.frame_ref = sd.frame_ref[:0]
                sd.frame_block = sd.frame_block[:0]
            self.queue.put(("result", iid, res, sd))
            done.append(res)
        try:
            if done:
                aqc.append_history(done, self.history_path)
        except OSError:
            pass
        self.queue.put(("finished", len(done)))

    def _poll(self):
        try:
            while True:
                msg = self.queue.get_nowait()
                kind = msg[0]
                if kind == "start":
                    _, iid, n, total = msg
                    self.tree.item(iid, values=self._row(iid, None, "analysing…"), tags=("analysing",))
                    self.tree.see(iid)
                    self.status.set(f"Analysing {n + 1}/{total}: {Path(self.items[iid]['path']).name}")
                elif kind == "progress":
                    self.progress["value"] = msg[1] * 100
                elif kind == "result":
                    _, iid, res, sd = msg
                    if iid in self.items:
                        self.items[iid].update(result=res, sd=sd)
                        self.tree.item(iid, values=self._row(iid, res), tags=(res.verdict,))
                        if not self.tree.selection() or self.tree.selection() == (iid,):
                            self.tree.selection_set(iid)
                            self.show_selected()
                elif kind == "cancelled":
                    iid = msg[1]
                    if iid in self.items:
                        self.tree.item(iid, values=self._row(iid, None, "queued"), tags=("queued",))
                elif kind == "finished":
                    self.btn_run.configure(state="normal")
                    self.btn_stop.configure(state="disabled")
                    self.progress["value"] = 0
                    self.status.set(self._summary_text(msg[1]))
        except queue.Empty:
            pass
        self.root.after(100, self._poll)

    def _row(self, iid, res, verdict_text=None):
        name = Path(self.items[iid]["path"]).name
        if res is None:
            return (name, verdict_text or "") + ("",) * (len(COLUMNS) - 2)
        fmt = f"{res.codec} {res.sample_rate / 1000:g}kHz"
        if res.declared_bitrate_kbps:
            fmt += f" {res.declared_bitrate_kbps:.0f}k"
        flag = {"lossy-source": "FAKE LOSSLESS", "likely-lossy-source": "LOSSY SOURCE?",
                "upsampled": "UPSAMPLED", "padded-bit-depth": "PADDED BITS",
                "genuine": "genuine lossless"}.get(res.lossless_check, "")
        if res.is_fake and not flag:
            flag = "FAKE"
        return (name, res.verdict, res.quality_label, res.estimated_bitrate,
                f"{res.cutoff_hz / 1000:.1f} kHz" if res.cutoff_hz else "",
                f"{res.equivalent_mp3_kbps}k" if res.equivalent_mp3_kbps else "",
                f"{res.confidence * 100:.0f}%" if res.verdict != aqc.ERROR else "",
                aqc.fmt_bpm(res.bpm),
                f"{res.camelot} {res.key.replace(' minor', 'm').replace(' major', '')}" if res.key else "",
                f"{res.loudness_lufs}" if res.loudness_lufs is not None else "", fmt, flag)

    def _summary_text(self, n_done):
        rs = [v["result"] for v in self.items.values() if v["result"]]
        counts = {k: sum(r.verdict == k for r in rs) for k in
                  (aqc.PASS, aqc.BORDERLINE, aqc.FAIL, aqc.INCONCLUSIVE, aqc.ERROR)}
        fakes = sum(r.is_fake for r in rs)
        return (f"Done ({n_done} analysed).   " + "   ".join(f"{k}: {v}" for k, v in counts.items())
                + f"   FAKE: {fakes}")

    # ------------------------------------------------------------- details
    def _set_details_text(self, parts):
        self.details.configure(state="normal")
        self.details.delete("1.0", "end")
        for text, tag in parts:
            self.details.insert("end", text, tag)
        self.details.configure(state="disabled")

    def show_selected(self):
        sel = self.tree.selection()
        if not sel or sel[0] not in self.items:
            return
        item = self.items[sel[0]]
        res, sd = item["result"], item["sd"]
        if res is None:
            self._set_details_text([(Path(item["path"]).name + "\n", "h"), ("Not analysed yet.", "")])
            return
        parts = [(f"{res.verdict}\n", "h"), (f"{res.quality_label}\n", "b"),
                 (f"{res.summary}\n\n", "")]
        for note in res.notes:
            parts.append((f"⚠ {note}\n", "warn" if "FAKE" in note else ""))
        if res.notes:
            parts.append(("\n", ""))
        if res.verdict != aqc.ERROR:
            info = [
                ("Usable frequency range", f"up to {res.cutoff_hz / 1000:.1f} kHz" if res.cutoff_hz else "-"),
                ("Estimated source", res.estimated_bitrate),
                ("≈ MP3 equivalent", f"{res.equivalent_mp3_kbps} kbps" if res.equivalent_mp3_kbps else "-"),
                ("Confidence", f"{res.confidence * 100:.0f}%"),
                ("Lossless check", aqc.LOSSLESS_CHECK_LABELS.get(res.lossless_check, "n/a (lossy format)")
                 + (f", {res.effective_bits} of {res.bits_per_sample} bits used" if res.effective_bits else "")),
                ("Encoder signature", "yes – " + res.detection if res.encoder_signature else
                 f"no ({res.detection})" if res.detection else "no"),
                ("High-freq. energy", res.high_freq_energy),
                ("Cliff / floor depth", f"{res.cliff_drop_db} dB / {res.floor_depth_db} dB"),
                ("Slice cut-offs", ", ".join(f"{c / 1000:.1f}" for c in res.slice_cutoffs_hz) + " kHz"),
                ("Format", f"{res.codec} ({res.container}), {res.sample_rate} Hz, {res.channels} ch"
                           + (f", {res.bits_per_sample}-bit" if res.bits_per_sample else "")),
                ("Declared bitrate", f"{res.declared_bitrate_kbps:.0f} kbps" if res.declared_bitrate_kbps else "-"),
                ("Duration analysed", f"{res.analysed_s:.0f} of {res.duration_s:.0f} s"),
            ]
            for k, v in info:
                parts += [(f"{k}: ", "b"), (f"{v}\n", "")]
            track = [
                ("Tempo", f"{aqc.fmt_bpm(res.bpm)} BPM (beat clarity {res.bpm_confidence * 100:.0f}%)"
                 if res.bpm is not None else "no steady beat found" if res.bpm_confidence is not None else None),
                ("Key", f"{res.key} ({res.camelot}), mixes with {', '.join(aqc.compatible_keys(res.camelot)[1:])}"
                 if res.key else "no clear key" if res.key_confidence is not None else None),
                ("Energy / mood", f"{res.energy}/10, {res.mood} (rough estimate)" if res.energy is not None else None),
                ("Loudness", f"{res.loudness_lufs} LUFS integrated" if res.loudness_lufs is not None else None),
                ("True peak", f"{res.true_peak_dbtp} dBTP" + ("  ⚠ above -1 dBTP" if res.true_peak_dbtp > -1 else "")
                 if res.true_peak_dbtp is not None else None),
                ("Dynamics (PLR)", f"{res.plr_db} dB" if res.plr_db is not None else None),
                ("Stereo", f"width {res.stereo_width_pct} %, L/R correlation {res.phase_correlation}, "
                           f"out of phase {res.out_of_phase_pct} % of the time"
                           + ("  ⚠ not mono-safe" if res.phase_correlation < 0 or res.out_of_phase_pct > 10 else "")
                 if res.phase_correlation is not None else None),
                ("Balance", f"bass {res.bass_pct} % · mids {res.mid_pct} % · highs {res.treble_pct} %"
                 if res.bass_pct is not None else None),
            ]
            track = [(k, v) for k, v in track if v is not None]
            if track:
                parts.append(("\nTrack info & mix report\n", "b"))
                for k, v in track:
                    parts += [(f"{k}: ", "b"), (f"{v}\n", "warn" if "⚠" in v else "")]
        parts.append((f"\n{res.path}", ""))
        self._set_details_text(parts)
        if self.fig is not None:
            if sd is not None and res.verdict != aqc.ERROR:
                aqc.render_figure(res, sd, self.fig)
            else:
                self.fig.clear()
            self.canvas.draw_idle()

    # ---------------------------------------------------------- export etc.
    def export_csv(self):
        rs = [self.items[i]["result"] for i in self.tree.get_children() if self.items[i]["result"]]
        if not rs:
            messagebox.showinfo("Nothing to export", "Analyse some files first.")
            return
        path = filedialog.asksaveasfilename(defaultextension=".csv", filetypes=[("CSV", "*.csv")],
                                            initialfile="audio_quality_report.csv")
        if path:
            aqc.write_csv(rs, path)
            self.status.set(f"Exported {len(rs)} result(s) to {path}")

    def show_history(self):
        rows = aqc.load_history(self.history_path)
        win = tk.Toplevel(self.root)
        win.title(f"History – {len(rows)} check(s)")
        win.geometry("1000x500")
        cols = [("checked_at", "Checked", 150), ("verdict", "Verdict", 95),
                ("cutoff", "Cut-off", 70), ("quality", "Quality", 230), ("path", "File", 420)]
        tv = ttk.Treeview(win, columns=[c[0] for c in cols], show="headings")
        for key, title, width in cols:
            tv.heading(key, text=title)
            tv.column(key, width=width, anchor="w", stretch=key == "path")
        for v, col in VERDICT_COLORS.items():
            tv.tag_configure(v, background=col)
        for r in reversed(rows):
            cut = r.get("cutoff_hz")
            tv.insert("", "end", values=(r.get("checked_at", ""), r.get("verdict", ""),
                                         f"{cut / 1000:.1f} kHz" if cut else "",
                                         r.get("quality_label", ""), r.get("path", "")),
                      tags=(r.get("verdict", ""),))
        tv.pack(fill="both", expand=True)
        btns = ttk.Frame(win, padding=6)
        btns.pack(fill="x")

        def export():
            p = filedialog.asksaveasfilename(parent=win, defaultextension=".csv",
                                             filetypes=[("CSV", "*.csv")], initialfile="history.csv")
            if p:
                import csv
                with open(p, "w", newline="", encoding="utf-8-sig") as fh:
                    w = csv.DictWriter(fh, fieldnames=aqc.CSV_FIELDS, extrasaction="ignore")
                    w.writeheader()
                    for r in rows:
                        r = dict(r)
                        r["notes"] = " | ".join(r.get("notes") or [])
                        r["slice_cutoffs_hz"] = " ".join(str(int(x)) for x in r.get("slice_cutoffs_hz") or [])
                        w.writerow(r)

        def clear():
            if messagebox.askyesno("Clear history", "Delete the whole check history?", parent=win):
                try:
                    os.remove(self.history_path)
                except FileNotFoundError:
                    pass
                tv.delete(*tv.get_children())

        ttk.Button(btns, text="Export CSV…", command=export).pack(side="left")
        ttk.Button(btns, text="Clear history", command=clear).pack(side="right")


def run_gui(paths=None, history_path: Path | None = None,
            min_cutoff: float = aqc.DEFAULT_MIN_CUTOFF_HZ):
    try:
        from tkinterdnd2 import TkinterDnD
        root = TkinterDnD.Tk()
    except Exception:  # noqa: BLE001
        root = tk.Tk()
    if os.name == "nt":
        try:
            import ctypes
            ctypes.windll.shcore.SetProcessDpiAwareness(1)
        except Exception:  # noqa: BLE001
            pass
    try:
        ttk.Style().theme_use("vista" if os.name == "nt" else "clam")
    except tk.TclError:
        pass
    app = App(root, history_path or aqc.default_history_path(), min_cutoff)
    if paths:
        app.add_paths(paths)
        app.start()
    root.mainloop()


if __name__ == "__main__":
    run_gui(sys.argv[1:])
