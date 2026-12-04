# Storyloom for macOS

Build on an Apple silicon Mac with Xcode, Python 3, and Homebrew FFmpeg. The app targets macOS 14 or later.

```sh
brew install ffmpeg
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/requirements.txt
native/build.sh
open native/build/Storyloom.app
```

The app starts and stops its own Python backend on a private loopback port. The full editor runs in the app window. Open a Storyloom project there, then drag the handles or use the arrows and **Tape** in the two-column script. Source selection, project save, project reopen, playback, transcript export, Word export, and timeline XML export are available in that window. Storyloom opens to a welcome screen with up to twelve recent projects and options to open another project or start fresh. A project opens only when selected. Clicking Storyloom in the editor returns to the welcome screen; Continue current project returns to the work already in memory.

The build uses the workspace’s `.venv/bin/python` by default. Set `STORYLOOM_PYTHON` at build time to use another interpreter with the packages in `backend/requirements.txt`. This development build uses the installed FFmpeg and FFprobe for media, and bundles NVIDIA NeMo Speech and two Nemotron models for transcription. The first build downloads the pinned runtime and about 810 MiB of model weights into the workspace build folder. The default paths are defined in `backend/standalone.py`. Timeline XML export requires a common frame rate across the used sources.

## AI workflow

- **Local model** connects to an OpenAI-compatible chat completions API. Enter the API base URL and its exact model ID. For a remote model host, use that machine’s reachable LAN address and API port. Use **Test model connection** before sending any transcript. An optional bearer key stays in the open app session.
- **ChatGPT / manual handoff** lets you copy or save a prompt, open ChatGPT, and paste the discovery JSON back into Storyloom. Choose a pitch or write your own, then copy or save the script prompt. Paste the returned script JSON or choose its response file and click **Open draft**.
- **Claude Code** uses the installed, signed-in Claude Code CLI for direct discovery and drafting. Install from the official Claude Code guide, then run `claude auth login` and `claude auth status`. The app Help menu includes setup steps for every provider.
- **ChatGPT plan (direct, default)** uses OpenAI’s official Sign in with ChatGPT flow for locally run open-source apps. Choose it in AI workflow settings, then **Continue with ChatGPT**. Select an account/workspace and model after sign-in. Credentials and the installation host ID stay in macOS Keychain; projects never contain tokens. Eligible requests use your ChatGPT plan. Limits and permission failures stop the request without automatic provider or billing fallback. Manage usage at [ChatGPT usage settings](https://chatgpt.com/settings/usage).

## Native script preview and batch export

Use **File → Open Script Preview Window** to open the separate SwiftUI review view. Its **Edit in Storyloom** button opens the same saved file in the editor. The review view uses AVPlayer and can export Word or timeline XML without the editor window.

```sh
native/build/Storyloom.app/Contents/MacOS/Storyloom --export input.project.json output.xml
native/build/Storyloom.app/Contents/MacOS/Storyloom --export-docx input.project.json output.docx
```

## Design pass — December 4, 2026

The editor has Sources, Find the story, and Script & review, plus a separate blue Selects reel workspace. The script and persistent Viewer share one screen, with Play/Pause/Stop and previous/next-card controls. Opening a saved project goes directly to Script when it has a draft, otherwise Sources. Story suggestions and raw transcript export stay collapsed until needed. The script uses a light reading surface inside the dark application shell; The two-column script has a drag handle, small move arrows, and a Tape control on each row. Each card can be auditioned directly or matched into surrounding source transcript passages; those passages can be added before or after the card.

## Portable build plan

The current `native/build/Storyloom.app` is a local development build, **not portable yet**. Its Python interpreter is configured with an absolute workspace path. That interpreter uses the Python framework inside Xcode. The backend also uses Homebrew FFmpeg and FFprobe. Copying this app alone to another Mac will not work.

Next packaging milestone, after local UX acceptance:

1. Bundle the required tools for Apple silicon. Keep the macOS 14 deployment target where the bundled dependencies support it. Verify the package on a second Mac before distribution. An Intel build would need compatible media tools and a speech runtime.
2. Bundle a relocatable Python runtime and only the backend’s runtime dependencies (FastAPI, Uvicorn, Pydantic, HTTPX, PyJWT, cryptography and their dependencies). Exclude test tools and the unrelated Premiere/Playwright server dependencies. Use bundle-relative paths in both the editor backend launcher and native batch exporter.
3. Bundle FFmpeg, FFprobe and their non-system libraries. The current Homebrew executables link to `/opt/homebrew` libraries, so copying the executables alone is insufficient. Audit and rewrite library paths recursively, or use a deliberately self-contained tool build. Include applicable third-party license notices with the selected binaries.
4. Retain the packaged NeMo Speech runtime and both Nemotron models with their notices. Verify the app-relative paths after packaging. Keep user settings and working data outside the bundle. Do not include login sessions, API keys, local projects or media.
5. Keep direct ChatGPT sign-in and manual handoff usable without developer tools. Build/sign the native Keychain helper along with the app and include the OpenAI sign-in mark attribution. Local model mode needs a reachable model server; Claude Code mode remains optional and needs its own installation/sign-in. Neither is required to open projects, edit, play source clips or export.
6. Produce an ad-hoc signed ZIP for the first work test, with no Developer ID signing or notarization milestone required yet. Verify all nested executables and the final app signature after packaging.
7. Test a copy at a path containing spaces, with the original workspace and developer-tool paths unavailable. Open a project, relink a work-machine clip, transcribe a short range, save/reopen, play the draft, export Word and timeline XML, and exercise the native script-preview exporter. Confirm no requests go to an external AI provider unless the user chooses a workflow that sends them.

Project files store source-media paths; the work Mac will need the source clips and may require relinking. Media is not implicitly copied into the app or project file. This milestone prepares a portable app; a media-collecting project package is separate work.

## Project storage and saves

New Project asks for a name and location before adding source footage. The JSON project contains source links and metadata, transcripts and word timings, transcript marks, the brief, discovery pitches and editorial notes, the chosen pitch, draft prompt/reply state, cards, and word cuts. Source video is linked rather than copied. Close Project returns to the welcome screen with Save, Discard Changes, and Cancel available when needed. Sources can import and export native Storyloom transcript JSON and import clip-relative SRT. Native JSON retains voice groups, confirmed speaker labels, marks and word timings. Imports are saved in the project. Existing version-1 and version-2 projects remain readable; an empty version-2 project is valid for initial setup.

Save updates the current file atomically, with no Save dialog. Save As chooses a new file and makes it the current project. Source registration, completed transcription, and discovery results are saved automatically to the chosen project. Other editing changes show an unsaved indicator and can be saved with Command-S. Quitting with unsaved changes asks whether to save; quitting during a processing job asks the user to finish or cancel it first.

Processing uses a visible `Project Name.work` folder beside the project. Each job owns a unique scratch subfolder and deletes its audio/JSON intermediates on success, failure, or cancellation. The work root is removed when empty; unrelated files are preserved. A forced kill or power loss can leave this folder behind; remove it only when the app is closed. Projects cannot be switched while a job is active.

Storyloom does not create persistent transcription/media caches in Library. It uses macOS preferences for recent paths and AI preferences, Keychain for ChatGPT credentials, a nonpersistent WebKit store, and a small temporary ready/log directory while its local backend runs (removed on normal exit). Claude Code owns its own login/support files; Storyloom invokes it with tools disabled and no session persistence, from the project’s scratch folder.

## Transcription, duration and word editing

Audio preparation shows measured progress. The progress bar stays active while Nemotron transcribes and groups speakers, since the CLI has no per-clip percentage. Cancel stops the subprocess and cleans its scratch folder. Completed transcription saves into the project and offers **Find the story**. Existing transcripts stay readable and do not need to be regenerated.

In **Sources**, expand **Review speakers** to see the voice groups. Storyloom proposes names locally when a group contains a clear self-introduction. **Suggest names from context** uses the selected AI provider after you approve sharing the included transcript. Review the cited lines before applying a suggestion. Click a speaker chip in Sources or the script to enter a name or pick one you already use. Apply it to that voice in the current source, correct a single passage, or rename a confirmed name across the project. Voice groups are local to each transcription. Use the same confirmed name across clips to link an interviewee in the script and speaking-time totals.

Duration fields accept `2:30`, `2m 30s`, `1h 2m`, or `150` (plain numbers mean seconds). Stored timing remains numeric seconds.

**Strike selected words** marks an instant paper edit in the Audio column. It works with any selection, including old or imported transcripts. The marks appear in the app, HTML and Word. Playback keeps the recorded bite available for auditioning, and timeline XML adds an editor marker at the start of the card with the proposed wording to remove. Undo with Command-Z. Previously saved timed cuts retain their playback and export behavior.

## Direct ChatGPT implementation

`backend/chatgpt_plan.py` implements OAuth Authorization Code + PKCE, one-time state and nonce validation, JWKS/RS256 identity checks, dynamic client registration, separate account/workspace records, refresh-token rotation, revocation, the account-specific model catalog, and streaming Responses calls. `native/Credentials.swift` accesses Keychain through stdin/stdout pipes; no credentials appear in process arguments, project files, browser storage or logs. The system browser receives the OpenAI authorization URL through the native bridge, not the editor page.

The provider uses only `https://api.openai.com/v1/models` and `/v1/responses` for model work. Every Responses call includes `store: false`, `stream: true`, a self-contained input array and developer instructions. It sends no system-role messages, temperature, output-token limit, previous response ID, unsupported tool capability or persistent conversation reference. Full story context is rebuilt from the current project. A response is accepted only after `response.completed`; partial output, interrupted streams and error events are rejected. Upstream HTTP status, error body/code and request ID are available in connection diagnostics. Sign-in without the plan-usage scope is retained but inference is disabled.

Canonical sources checked December 4, 2026: [sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in), [models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference), [preview limits](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations), [accounts and refresh](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions), [errors](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery), and [UI guidelines](https://developers.openai.com/siwc/ui-ux-guidelines).

The local app is implemented and covered by mocked protocol tests; successful live consent, model discovery and inference require the user’s own sign-in and remain a separate acceptance check until actually observed.

## Selects reel and ReVox suggestions

The blue **Selects reel** tab collects potentially useful bites independently of story discovery. **Find interesting bites** uses the selected AI provider and requests exact, consecutive eligible transcript passages with a title and editorial reason. It does not require a supported storyline. Manual ChatGPT prompt/reply handoff is also available. **Add marked favorites** and **Add to selects** on a source passage work without AI.

The gallery auditions bites in the same Viewer, supports inclusion/exclusion and source/suggested/custom ordering, and can add a bite to the story script. **Export selects XML** creates a separate file and a sequence named `Storyloom Selects`; File → Export includes the same action. The reel, inclusion flags, ordering and reasons are embedded in the project file. Source media remains linked.

ReVox appears only as an editorial suggestion and website link for sticky audio situations. Written changes, speech splices and uncertain transcript words are review cues, not claims that Storyloom detected an audio defect. Editors should check the original recording first; ReVox may be useful for separating speakers or generating a replacement word or take. Storyloom does not transfer media, launch or automate ReVox, or build a repair workflow. ReVox’s current local README documents two-speaker separation, experimental three-speaker separation, and word/take generation from voice references.

## Editing approach / radio cut

The deliverable brief has **Editing approach**, shown again in the draft controls. Default **Radio-cut first** assumes an experienced editor can splice exact words, phrases and sentences and cover the picture. **Comfortable with phrase & sentence splices** and **Prefer continuous bites** are alternatives. This per-project choice is included in discovery and drafting prompts.

The draft contract accepts `word_spans` for partial-passage edits only where saved word timings agree with the recorded transcript. Word positions are 1-based and inclusive. The importer resolves those positions to real source times and rejects invented words, out-of-range spans or a cross-source word splice within one card. Separate adjacent cards can join source clips. Older sources without word timings remain usable for whole-passage splices; finer proposals are kept as edit notes rather than represented as completed media cuts.
