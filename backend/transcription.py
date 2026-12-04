"""Bounded local transcription jobs; scratch audio lives beside the selected project."""
import json
from math import isfinite
from pathlib import Path
import re
import subprocess
import tempfile
from threading import Event, Lock, Thread, Timer
import secrets


SENTENCE_END = re.compile(r"[.!?…][\"'”’)]*$")
ABBREVIATION = re.compile(r"(?:\b(?:Mr|Mrs|Ms|Dr|St|Jr|Sr|Prof|vs|etc)\.|\b[A-Za-z]\.)$", re.I)


def nemotron_lines(result, source_start, duration, take_id):
    """Convert NeMo's clip-relative word times into source passages and voice groups."""
    lines, group = [], []

    def emit():
        text = " ".join(word["text"] for word in group)
        ranges, offset = [], 0
        for word in group:
            length = len(word["text"].encode("utf-16-le")) // 2
            if word["confidence"] is not None and word["confidence"] < .5:
                ranges.append({"start": offset, "end": offset + length})
            offset += length + 1
        speaker = group[0]["speaker"]
        lines.append({
            "id": len(lines) + 1, "text": text,
            "start": group[0]["start"], "end": max(word["end"] for word in group),
            "words": [{key: word[key] for key in ("text", "start", "end")}
                      for word in group if word["end"] > word["start"]],
            "low_confidence": ranges,
            **({"speaker_group": f"{take_id}:{speaker}", "speaker_number": speaker} if speaker else {}),
            **({"context_only": True} if not lines and source_start > 0 and text[0].islower() else {}),
        })
        group.clear()

    for word in result["words"]:
        text = word["word"].strip()
        if not text:
            continue
        start, end = word["start"], word["end"]
        if not (isfinite(start) and isfinite(end) and end >= start):
            raise ValueError("Nemotron returned an invalid word timestamp.")
        start, end = (round(source_start + max(0, min(duration, value)), 3) for value in (start, end))
        punctuation = not any(character.isalnum() for character in text)
        speaker = word.get("speaker")
        if group and punctuation:
            group[-1]["text"] += text
        else:
            if punctuation and start == end:
                continue
            if group and (speaker != group[-1]["speaker"] or
                          start - group[-1]["end"] > 1.5 or
                          start - group[0]["start"] >= 18):
                emit()
            group.append({"text": text, "start": start, "end": end,
                          "confidence": word.get("confidence"), "speaker": speaker})
        if SENTENCE_END.search(group[-1]["text"]) and not ABBREVIATION.search(group[-1]["text"]):
            emit()
    if group:
        emit()
    if not lines and not result["text"].strip():
        raise ValueError("No speech was detected in the selected audio track and range.")
    lexical = lambda text: re.sub(r"[\W_]+", "", text.casefold())
    if not any(line["words"] for line in lines) or lexical(result["text"]) != lexical(
            " ".join(line["text"] for line in lines)):
        raise ValueError("Nemotron could not match all transcribed speech to timestamps. Try a shorter range.")
    return lines


class TranscriptionJobs:
    def __init__(self):
        self.jobs = {}
        self.lock = Lock()
        self.guard = Lock()

    def start(self, *, path, track, start, seconds, scratch, ffmpeg, nemo, asr_model, diar_model):
        if not self.guard.acquire(blocking=False):
            raise RuntimeError("A transcription is already running.")
        identifier = secrets.token_urlsafe(24)
        job = {"id": identifier, "state": "running", "phase": "Preparing audio", "percent": 0,
               "cancel": Event(), "process": None}
        with self.lock:
            # Retain a small in-memory history only; no transcript or job log is written to Library.
            for key in list(self.jobs):
                if len(self.jobs) < 8:
                    break
                if self.jobs[key]["state"] != "running":
                    del self.jobs[key]
            self.jobs[identifier] = job
        worker = Thread(target=self._work, kwargs=dict(job=job, path=path, track=track, start=start,
               seconds=seconds, scratch=Path(scratch), ffmpeg=ffmpeg, nemo=nemo,
               asr_model=asr_model, diar_model=diar_model), daemon=True)
        job["worker"] = worker
        worker.start()
        return identifier

    def status(self, identifier):
        with self.lock:
            job = self.jobs.get(identifier)
            if job is None:
                return None
            return {key: value for key, value in job.items() if key not in {"cancel", "process", "worker"}}

    def cancel(self, identifier):
        with self.lock:
            job = self.jobs.get(identifier)
            if job is None:
                return False
            if job["state"] == "running":
                job["cancel"].set()
                process = job["process"]
                if process is not None and process.poll() is None:
                    process.terminate()
            return True

    def shutdown(self):
        for identifier in list(self.jobs):
            self.cancel(identifier)
        for job in list(self.jobs.values()):
            worker = job.get("worker")
            if worker and worker.is_alive():
                worker.join(timeout=3)

    def _update(self, job, **changes):
        with self.lock:
            job.update(changes)

    def _run(self, job, args, timeout, progress):
        if job["cancel"].is_set():
            raise InterruptedError("Transcription canceled.")
        process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   text=True, bufsize=1)
        expired = Event()

        def terminate():
            expired.set()
            if process.poll() is None:
                process.kill()

        timer = Timer(timeout, terminate)
        timer.daemon = True
        self._update(job, process=process)
        timer.start()
        try:
            if job["cancel"].is_set():
                process.terminate()
            for line in process.stdout:
                progress(line)
            code = process.wait()
            if job["cancel"].is_set():
                raise InterruptedError("Transcription canceled.")
            if expired.is_set():
                raise RuntimeError("The local transcription tool timed out.")
            if code:
                raise RuntimeError(f"{Path(args[0]).name} could not process this source (exit {code}).")
        finally:
            timer.cancel()
            if process.poll() is None:
                process.kill()
            process.wait()
            process.stdout.close()
            self._update(job, process=None)

    def _work(self, *, job, path, track, start, seconds, scratch, ffmpeg, nemo, asr_model, diar_model):
        outcome = {}
        try:
            if scratch.is_symlink():
                raise RuntimeError("The project work folder must not be a symbolic link.")
            scratch.mkdir(parents=False, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix="transcribe-", dir=scratch) as temp:
                wav = str(Path(temp) / "audio.wav")
                output = Path(temp) / "transcript.json"

                def audio_progress(line):
                    if line.startswith("out_time_us="):
                        try:
                            value = min(9, max(0, int(line.split("=", 1)[1]) / (seconds * 1_000_000) * 10))
                            self._update(job, percent=round(value))
                        except ValueError:
                            pass

                self._run(job, [ffmpeg, "-v", "error", "-nostdin", "-progress", "pipe:1", "-nostats",
                    "-ss", str(start), "-i", str(path), "-t", str(seconds), "-map", f"0:a:{track}",
                    "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav], 600, audio_progress)
                self._update(job, phase="Transcribing and grouping speakers", percent=None)
                self._run(job, [nemo, "transcribe", wav, "--model", str(asr_model),
                    "--diar-model", str(diar_model), "--language", "en", "--format", "json",
                    "--output", str(output)], 3600, lambda _line: None)
                if job["cancel"].is_set():
                    raise InterruptedError("Transcription canceled.")
                result = json.loads(output.read_text(encoding="utf-8"))
                outcome = {"state": "complete", "phase": "Complete", "percent": 100,
                           "lines": nemotron_lines(result, start, seconds, job["id"])}
        except InterruptedError:
            outcome = {"state": "canceled", "phase": "Canceled"}
        except Exception as exc:
            outcome = {"state": "failed", "phase": "Failed", "error": str(exc)}
        finally:
            try:
                scratch.rmdir()  # Remove only our empty work root; never remove other project files.
            except OSError:
                pass
            self._update(job, **outcome)
            self.guard.release()
