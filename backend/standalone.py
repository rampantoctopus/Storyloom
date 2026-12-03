"""Local interview transcript review. Run with python -m backend.standalone."""
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
from threading import Lock
from typing import Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel, Field
import uvicorn
from .nle_xml import TimelineStep, rough_cut_xml

app = FastAPI()
token = secrets.token_urlsafe(32)
clips: dict[str, Path] = {}
transcription_lock = Lock()
claude_lock = Lock()
model = Path(os.environ.get("RUFFCUT_WHISPER_MODEL",
                           "/Volumes/Evo960/Models/whisper/ggml-base.en.bin"))
whisper = os.environ.get("RUFFCUT_WHISPER", "/opt/homebrew/bin/whisper-cli")
ffmpeg = os.environ.get("RUFFCUT_FFMPEG", "/opt/homebrew/bin/ffmpeg")
ffprobe = os.environ.get("RUFFCUT_FFPROBE", "/opt/homebrew/bin/ffprobe")
claude = os.environ.get("RUFFCUT_CLAUDE", "/opt/homebrew/bin/claude")
WORD_CONFIDENCE_THRESHOLD = 0.5


def low_confidence_words(line: dict) -> list:
    """Return browser text offsets for words with a low-scoring lexical token."""
    scores = []
    pieces = []
    for token_data in line.get("tokens", []):
        piece = token_data["text"]
        if re.fullmatch(r"\[_[^\]]*\]", piece):
            continue
        score = token_data.get("p")
        pieces.append(piece)
        scores.extend([score] * len(piece))
    raw = "".join(pieces)
    text = line["text"].strip()
    if raw.strip() != text:
        return []
    leading = len(raw) - len(raw.lstrip())
    ranges = []
    for word in re.finditer(r"[^\W_]+(?:['’][^\W_]+)*", text):
        word_scores = scores[leading + word.start():leading + word.end()]
        if any(score is not None and score < WORD_CONFIDENCE_THRESHOLD for score in word_scores):
            ranges.append({"start": len(text[:word.start()].encode("utf-16-le")) // 2,
                           "end": len(text[:word.end()].encode("utf-16-le")) // 2})
    return ranges


SENTENCE_END = re.compile(r"[.!?][\"'”’)]*$")
ABBREVIATION = re.compile(r"(?:\b(?:Mr|Mrs|Ms|Dr|St|Jr|Sr|Prof|vs|etc)\.|\b[A-Za-z]\.)$", re.I)


def sentence_lines(segments: list, source_start: float) -> list:
    """Group timed Whisper words into editable passages without inventing timings."""
    lines = []
    group = []

    def emit(complete: bool):
        text = "".join(segment["text"] for segment in group).strip()
        tokens = [token for segment in group for token in segment.get("tokens", [])]
        leading_fragment = (not lines and source_start > 0 and text[0].islower())
        lines.append({
            "id": len(lines) + 1, "text": text,
            "start": round(source_start + group[0]["offsets"]["from"] / 1000, 3),
            "end": round(source_start + group[-1]["offsets"]["to"] / 1000, 3),
            "low_confidence": low_confidence_words({"text": text, "tokens": tokens}),
            **({"context_only": True} if leading_fragment or not complete else {}),
        })
        group.clear()

    for segment in segments:
        word = segment["text"].strip()
        if not word:
            continue
        group.append(segment)
        if SENTENCE_END.search(word) and not ABBREVIATION.search(word):
            emit(complete=True)
    if group:
        emit(complete=False)
    return lines


@app.middleware("http")
async def local_requests(request: Request, call_next):
    if request.headers.get("host") != "127.0.0.1:8766":
        return HTMLResponse("Invalid host", status_code=400)
    if request.method == "POST" and request.headers.get("x-local-token") != token:
        return HTMLResponse("Invalid token", status_code=403)
    return await call_next(request)


def run(*args: str, timeout: int = 60) -> str:
    try:
        return subprocess.run(args, capture_output=True, check=True, text=True,
                              timeout=timeout).stdout
    except (OSError, subprocess.SubprocessError) as exc:
        raise HTTPException(502, f"{Path(args[0]).name} failed: {exc}") from exc


def probe(path: Path) -> dict:
    data = json.loads(run(ffprobe, "-v", "error", "-show_streams", "-show_format",
                          "-of", "json", str(path)))
    video = next((s for s in data["streams"] if s["codec_type"] == "video"), None)
    tracks = [s for s in data["streams"] if s["codec_type"] == "audio"]
    if not video or not tracks:
        raise HTTPException(422, "Choose a video with an audio track.")
    return {
        "name": path.name,
        "duration": float(data["format"]["duration"]),
        "frame_rate": video["r_frame_rate"],
        "width": video["width"],
        "height": video["height"],
        "timecode": video.get("tags", {}).get("timecode"),
        "tracks": [
            {"index": index, "channels": stream["channels"],
             "title": stream.get("tags", {}).get("title", "")}
            for index, stream in enumerate(tracks)
        ],
    }


def get_clip(clip_id: str) -> Path:
    path = clips.get(clip_id)
    if path is None or not path.is_file():
        raise HTTPException(404, "Select the clip again.")
    return path


class ClaudePrompt(BaseModel):
    prompt: str = Field(min_length=1, max_length=500_000)


@app.post("/claude")
def ask_claude(body: ClaudePrompt):
    if not claude_lock.acquire(blocking=False):
        raise HTTPException(409, "Claude is already working on a request.")
    try:
        env = os.environ.copy()
        for name in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
                     "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK",
                     "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"):
            env.pop(name, None)
        with tempfile.TemporaryDirectory(prefix="ruffcut-claude-") as cwd:
            result = subprocess.run(
                [claude, "-p", "--output-format", "json", "--tools", "",
                 "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence"],
                input=body.prompt, capture_output=True, text=True, cwd=cwd, env=env,
                timeout=240,
            )
        reply = json.loads(result.stdout)
        message = reply.get("result")
        if isinstance(message, str) and message.startswith("Not logged in"):
            raise HTTPException(503, "Claude Code cannot access your sign-in from this process. Try starting Interview Review from the Terminal where Claude works, or use the manual prompt.")
        if result.returncode or reply.get("is_error") or not isinstance(message, str) or not message.strip():
            raise HTTPException(502, "Claude Code returned no usable reply.")
        return {"reply": message}
    except FileNotFoundError as exc:
        raise HTTPException(503, "Claude Code was not found. Set RUFFCUT_CLAUDE to its executable path.") from exc
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(504, "Claude Code timed out. Try a shorter transcript or use the manual prompt.") from exc
    except (OSError, ValueError, AttributeError) as exc:
        raise HTTPException(502, "Claude Code could not return a usable reply.") from exc
    finally:
        claude_lock.release()


def register_clip(path: Path, info: dict):
    clip_id = secrets.token_urlsafe(24)
    clips[clip_id] = path
    return {"id": clip_id, "path": str(path), "size": path.stat().st_size, **info}


class SavedSource(BaseModel):
    path: Optional[str] = None
    name: str
    duration: float
    frame_rate: str
    timecode: Optional[str] = None
    size: Optional[int] = None


def restore_clip(path: Path, expected: SavedSource, allow_renamed: bool = False):
    if (not path.is_absolute() or not path.is_file()
            or (not allow_renamed and path.name != expected.name)
            or (expected.size is not None and path.stat().st_size != expected.size)):
        raise HTTPException(404, "Source media could not be located.")
    info = probe(path)
    if (abs(info["duration"] - expected.duration) >= 0.01
            or info["frame_rate"] != expected.frame_rate or info["timecode"] != expected.timecode):
        raise HTTPException(422, "The selected file does not match the saved source metadata.")
    return register_clip(path, info)


@app.post("/pick")
def pick(expected: Optional[SavedSource] = None):
    prompt = f"Locate {expected.name}" if expected else "Choose an interview clip"
    selected = run(
        "/usr/bin/osascript", "-e",
        "on run argv\ntry\nreturn POSIX path of (choose file with prompt (item 1 of argv))\n"
        'on error number -128\nreturn ""\nend try\nend run',
        prompt, timeout=300,
    ).removesuffix("\n")
    if not selected:
        return None
    path = Path(selected)
    return restore_clip(path, expected, allow_renamed=True) if expected else register_clip(path, probe(path))


@app.post("/reconnect")
def reconnect(sources: list[SavedSource]):
    results = []
    for source in sources:
        try:
            results.append(restore_clip(Path(source.path or ""), source))
        except (HTTPException, OSError):
            results.append(None)
    return results


@app.get("/media/{clip_id}")
def media(clip_id: str):
    return FileResponse(get_clip(clip_id), content_disposition_type="inline")


@app.post("/export-xml")
def export_xml(steps: list[TimelineStep]):
    try:
        sources = {}
        for step in steps:
            if step.clip_id and step.clip_id not in sources:
                path = get_clip(step.clip_id)
                sources[step.clip_id] = (path, probe(path))
        return {"xml": rough_cut_xml(sources, steps)}
    except (ValueError, ZeroDivisionError) as exc:
        raise HTTPException(422, str(exc)) from exc


@app.post("/transcribe/{clip_id}")
def transcribe(clip_id: str, track: int = 0, start: float = 0,
               seconds: Optional[float] = None):
    path = get_clip(clip_id)
    info = probe(path)
    if seconds is None:
        seconds = info["duration"] - start
    if not (0 <= track < len(info["tracks"]) and 0 <= start < info["duration"]
            and 0 < seconds <= info["duration"] + 1):
        raise HTTPException(422, "Choose a valid track and time range.")
    if not model.is_file():
        raise HTTPException(503, "Whisper model missing. Set RUFFCUT_WHISPER_MODEL.")
    if not transcription_lock.acquire(blocking=False):
        raise HTTPException(409, "A transcription is already running.")
    try:
        with tempfile.TemporaryDirectory(prefix="ruffcut-") as temp:
            wav = str(Path(temp) / "audio.wav")
            output = Path(temp) / "transcript"
            run(ffmpeg, "-v", "error", "-nostdin", "-ss", str(start), "-i", str(path),
                "-t", str(seconds), "-map", f"0:a:{track}", "-ac", "1", "-ar",
                "16000", "-c:a", "pcm_s16le", wav, timeout=600)
            run(whisper, "-ng", "-sow", "-ml", "1", "-m", str(model), "-f", wav, "-l", "en", "-ojf",
                "-of", str(output), timeout=3600)
            result = json.loads(output.with_suffix(".json").read_text())
    finally:
        transcription_lock.release()
    return sentence_lines(result["transcription"], start)


@app.get("/", response_class=HTMLResponse)
def home():
    return Path(__file__).with_name("standalone.html").read_text().replace(
        "__LOCAL_TOKEN__", token
    )


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8766, access_log=False)
