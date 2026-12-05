"""Local interview transcript review. Run with python -m backend.standalone."""
import json
from contextlib import asynccontextmanager
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
from threading import Lock, Thread
from time import sleep
from typing import Optional, Union
from urllib.parse import urlsplit, urlunsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, Response
import httpx
from pydantic import BaseModel, Field
import uvicorn
from .chatgpt_plan import ChatGPTPlan, PlanError
from .transcription import TranscriptionJobs
from .nle_xml import TimelineStep, rough_cut_xml
from .paper_timeline import TimelineDraft, timeline_from_draft
from .script_docx import DOCX_MIME, ScriptDocument, script_docx

@asynccontextmanager
async def lifespan(_app):
    try:
        yield
    finally:
        transcription_jobs.shutdown()


app = FastAPI(lifespan=lifespan)
token = secrets.token_urlsafe(32)
desktop = False
local_port = 8766
clips: dict[str, Path] = {}
transcription_jobs = TranscriptionJobs()
chatgpt = ChatGPTPlan()
project_file: Optional[Path] = None
claude_lock = Lock()
resources = Path(__file__).resolve().parent.parent
nemotron = resources / "nemotron"
if not nemotron.is_dir():
    nemotron = resources / "native" / "build" / "nemotron"
nemo = Path(os.environ.get("STORYLOOM_NEMO", nemotron / "nemo-speech-0.3.1-macos-aarch64-metal"
                           / "bin" / "nemo-speech"))
asr_model = Path(os.environ.get("STORYLOOM_NEMOTRON_ASR",
                                nemotron / "models" / "nemotron-3.5-asr-streaming-0.6b.q8_0.gguf"))
diar_model = Path(os.environ.get("STORYLOOM_NEMOTRON_DIAR",
                                 nemotron / "models" / "Nemotron-3-Diarization.q8_0.gguf"))
ffmpeg = os.environ.get("RUFFCUT_FFMPEG", "/opt/homebrew/bin/ffmpeg")
ffprobe = os.environ.get("RUFFCUT_FFPROBE", "/opt/homebrew/bin/ffprobe")
claude = os.environ.get("RUFFCUT_CLAUDE") or shutil.which("claude") or next(
    (str(path) for path in [Path.home() / ".local/bin/claude", Path("/opt/homebrew/bin/claude"),
                           Path("/usr/local/bin/claude")] if path.is_file()), "claude")


@app.middleware("http")
async def local_requests(request: Request, call_next):
    if request.headers.get("host") != f"127.0.0.1:{local_port}":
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


class ModelPrompt(ClaudePrompt):
    endpoint: str = Field(min_length=1, max_length=2048)
    model: str = Field(min_length=1, max_length=300)
    api_key: str = Field(default="", max_length=4096)


@app.post("/local-model")
def ask_local_model(body: ModelPrompt):
    try:
        url = urlsplit(body.endpoint.strip())
        if (url.scheme not in {"http", "https"} or not url.hostname or url.username
                or url.password or url.query or url.fragment):
            raise ValueError
        path = url.path.rstrip("/") or "/v1"
        if not path.endswith("/chat/completions"):
            path += "/chat/completions"
        endpoint = urlunsplit((url.scheme, url.netloc, path, "", ""))
    except ValueError as exc:
        raise HTTPException(422, "Enter an HTTP(S) API base URL or chat completions URL.") from exc
    headers = {"Authorization": "Bearer " + body.api_key} if body.api_key else {}
    try:
        response = httpx.post(endpoint, headers=headers, timeout=httpx.Timeout(240, connect=10),
                              trust_env=False, follow_redirects=False, json={
                                  "model": body.model.strip(),
                                  "messages": [{"role": "user", "content": body.prompt}],
                                  "stream": False,
                              })
        response.raise_for_status()
        reply = response.json()["choices"][0]["message"]["content"]
        if isinstance(reply, str) and reply.strip():
            return {"reply": reply}
    except httpx.HTTPStatusError as exc:
        raise HTTPException(502, f"The model server returned HTTP {exc.response.status_code}. Check the URL, model ID, and API key.") from exc
    except httpx.TimeoutException as exc:
        raise HTTPException(504, "The local model server timed out.") from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, "Could not reach the model server at that address.") from exc
    except (KeyError, IndexError, TypeError, ValueError):
        pass
    raise HTTPException(502, "The server returned no OpenAI-compatible assistant reply.")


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
        scratch = project_scratch()
        scratch.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="claude-", dir=scratch) as cwd:
            result = subprocess.run(
                [claude, "-p", "--output-format", "json", "--tools", "",
                 "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence"],
                input=body.prompt, capture_output=True, text=True, cwd=cwd, env=env,
                timeout=240,
            )
        reply = json.loads(result.stdout)
        message = reply.get("result")
        if isinstance(message, str) and message.startswith("Not logged in"):
            raise HTTPException(503, "Claude Code could not access your sign-in. Sign in to Claude Code or use the manual prompt.")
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
        try:
            project_scratch().rmdir()
        except (OSError, HTTPException):
            pass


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


class SelectedSource(BaseModel):
    path: str
    expected: Optional[SavedSource] = None


@app.post("/register-source")
def register_source(selection: SelectedSource):
    path = Path(selection.path)
    if not path.is_absolute() or not path.is_file():
        raise HTTPException(404, "Source media could not be located.")
    if selection.expected:
        return restore_clip(path, selection.expected, allow_renamed=True)
    return register_clip(path, probe(path))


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
def export_xml(draft: Union[list[TimelineStep], TimelineDraft], title: str = "Storyloom Rough Cut"):
    try:
        steps, applied, flagged = timeline_from_draft(draft) if isinstance(draft, TimelineDraft) else (draft, 0, 0)
        sources = {}
        for step in steps:
            if step.clip_id and step.clip_id not in sources:
                path = get_clip(step.clip_id)
                sources[step.clip_id] = (path, probe(path))
        return {"xml": rough_cut_xml(sources, steps, title=title), "strikes_applied": applied, "strikes_flagged": flagged}
    except (ValueError, ZeroDivisionError) as exc:
        raise HTTPException(422, str(exc)) from exc


@app.post("/export-selects-xml")
def export_selects_xml(steps: list[TimelineStep]):
    return export_xml(steps, title="Storyloom Selects")


@app.post("/export-docx")
def export_docx(script: ScriptDocument):
    return Response(script_docx(script), media_type=DOCX_MIME,
                    headers={"Content-Disposition": 'attachment; filename="storyloom-script.docx"'})


class ProjectLocation(BaseModel):
    path: str


def project_scratch() -> Path:
    if project_file is None:
        raise HTTPException(409, "Create or open a saved project before working.")
    name = project_file.name.removesuffix(".project.json").removesuffix(".json")
    scratch = project_file.parent / (name + ".work")
    if scratch.is_symlink():
        raise HTTPException(409, "The project work folder must not be a symbolic link.")
    return scratch


@app.post("/project-location")
def set_project_location(body: ProjectLocation):
    global project_file
    if transcription_jobs.guard.locked() or claude_lock.locked():
        raise HTTPException(409, "Wait for the current job before switching projects.")
    candidate = Path(body.path)
    if not candidate.is_absolute() or not candidate.is_file() or candidate.suffix != ".json":
        raise HTTPException(422, "Choose a saved Storyloom project file.")
    project_file = candidate
    return {"work_folder": str(project_scratch())}


@app.post("/close-project")
def close_project():
    global project_file
    if transcription_jobs.guard.locked() or claude_lock.locked():
        raise HTTPException(409, "Wait for processing to finish before closing the project.")
    project_file = None
    clips.clear()
    with transcription_jobs.lock:
        transcription_jobs.jobs.clear()
    return {"closed": True}


@app.post("/transcription-jobs/{clip_id}")
def start_transcription(clip_id: str, track: int = 0, start: float = 0,
                        seconds: Optional[float] = None):
    scratch = project_scratch()
    path = get_clip(clip_id)
    info = probe(path)
    if seconds is None:
        seconds = info["duration"] - start
    if not (0 <= track < len(info["tracks"]) and 0 <= start < info["duration"]
            and 0 < seconds <= info["duration"] - start + .05):
        raise HTTPException(422, "Choose a valid track and time range.")
    if not os.access(nemo, os.X_OK) or not asr_model.is_file() or not diar_model.is_file():
        raise HTTPException(503, "The local Nemotron tools or models are missing. Rebuild Storyloom to install them.")
    try:
        identifier = transcription_jobs.start(path=path, track=track, start=start, seconds=seconds,
            scratch=scratch, ffmpeg=ffmpeg, nemo=nemo, asr_model=asr_model, diar_model=diar_model)
    except RuntimeError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {"id": identifier}


@app.post("/transcription-status/{identifier}")
def transcription_status(identifier: str):
    status = transcription_jobs.status(identifier)
    if status is None:
        raise HTTPException(404, "This transcription job is no longer available.")
    return status


@app.post("/transcription-cancel/{identifier}")
def cancel_transcription(identifier: str):
    if not transcription_jobs.cancel(identifier):
        raise HTTPException(404, "This transcription job is no longer available.")
    return {"canceling": True}


def plan_call(operation):
    try:
        return operation()
    except PlanError as exc:
        chatgpt.last_error = exc.detail
        raise HTTPException(exc.status if exc.status >= 400 else 502, exc.detail) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(503, "Could not reach OpenAI. Your saved connection was kept; try again when the network is available.") from exc


class ChatGPTSelection(BaseModel):
    account: str = ""
    consent: bool = False
    model: str = ""


@app.post("/chatgpt/status")
def chatgpt_status():
    return plan_call(chatgpt.public_status)


@app.post("/chatgpt/start")
def chatgpt_start(body: ChatGPTSelection):
    return plan_call(lambda: {"url": chatgpt.start(f"http://127.0.0.1:{local_port}", body.account, body.consent)})


@app.get("/auth/callback", response_class=HTMLResponse)
def chatgpt_callback(request: Request):
    values = dict(request.query_params)
    if len(values) != len(request.query_params.multi_items()):
        return HTMLResponse("Invalid sign-in callback. Return to Storyloom and try again.", status_code=400,
                            headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})
    try:
        plan_call(lambda: chatgpt.callback(values))
        message = "Sign-in complete. Return to Storyloom. You can close this tab."
        status = 200
    except HTTPException:
        message = "Sign-in could not complete. Return to Storyloom for details. You can close this tab."
        status = 400
    return HTMLResponse("<!doctype html><meta charset=utf-8><title>Storyloom sign-in</title>"
                        "<style>body{font:18px system-ui;max-width:40rem;margin:15vh auto;padding:2rem}</style>"
                        "<h1>Storyloom</h1><p>" + message + "</p>", status_code=status,
                        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})


@app.post("/chatgpt/cancel")
def chatgpt_cancel():
    chatgpt.cancel()
    return {"canceled": True}


@app.post("/chatgpt/acknowledge")
def chatgpt_acknowledge():
    return plan_call(lambda: chatgpt.acknowledge() or {"ok": True})


@app.post("/chatgpt/select")
def chatgpt_select(body: ChatGPTSelection):
    return plan_call(lambda: chatgpt.select(body.account) or chatgpt.public_status())


@app.post("/chatgpt/sign-out")
def chatgpt_sign_out(body: ChatGPTSelection):
    return plan_call(lambda: chatgpt.sign_out(body.account))


@app.post("/chatgpt/models")
def chatgpt_models():
    return plan_call(lambda: {"models": chatgpt.models(refresh=True), "status": chatgpt.public_status()})


@app.post("/chatgpt/model")
def chatgpt_model(body: ChatGPTSelection):
    return plan_call(lambda: chatgpt.choose_model(body.model) or {"ok": True})


@app.post("/chatgpt/infer")
def chatgpt_infer(body: ClaudePrompt):
    return plan_call(lambda: chatgpt.infer(body.prompt))


@app.get("/chatgpt-mark.svg")
def chatgpt_mark():
    return FileResponse(Path(__file__).with_name("chatgpt-mark.svg"), media_type="image/svg+xml")


@app.get("/editor-model.js")
def editor_model():
    return FileResponse(Path(__file__).with_name("editor-model.js"), media_type="text/javascript")


@app.get("/brand.svg")
def brand():
    return FileResponse(Path(__file__).with_name("brand.svg"), media_type="image/svg+xml")


@app.get("/", response_class=HTMLResponse)
def home(request: Request):
    if desktop and not secrets.compare_digest(request.query_params.get("session", ""), token):
        raise HTTPException(404)
    return Path(__file__).with_name("standalone.html").read_text().replace(
        "__LOCAL_TOKEN__", token
    )


def run_desktop(ready: Path):
    global desktop, local_port
    desktop = True
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        local_port = listener.getsockname()[1]
        config = uvicorn.Config(app, host="127.0.0.1", port=local_port, access_log=False,
                                timeout_graceful_shutdown=3)
        server = uvicorn.Server(config)
        parent = os.getppid()

        def watch_parent():
            while os.getppid() == parent:
                sleep(1)
            server.should_exit = True

        Thread(target=watch_parent, daemon=True).start()
        ready.write_text(f"http://127.0.0.1:{local_port}/?session={token}")
        server.run(sockets=[listener])


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--desktop":
        run_desktop(Path(sys.argv[2]))
    else:
        uvicorn.run(app, host="127.0.0.1", port=local_port, access_log=False)
