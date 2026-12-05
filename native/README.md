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

## Outside transcripts and required script text

Choose **Import transcript** in Sources to add a standalone plain-text, SRT, WebVTT, Storyloom JSON, or Premiere clip transcript JSON. For a clip you already added, use **Import into selected source**. Caption timestamps are relative to the start of the clip. A plain-text transcript uses one passage per nonblank line and can include speaker labels in the form `Name: dialogue`.

For a transcript imported on its own, **Link video** attaches the matching footage whenever you have it. Timed captions can then be auditioned and cut at their saved boundaries. Plain-text passages support story discovery, drafting, and script export. They remain transcript-only until you have a timed version.

**Premiere Pro:** Import the clip JSON returned by Adobe’s transcript export API. Storyloom keeps the clip-relative word timings and speaker groups. Link it to the corresponding source or proxy, and use Storyloom transcript JSON to keep word timings and speaker edits when sharing with another Storyloom project.

**DaVinci Resolve:** Use SRT for the file handoff. Set its timestamps relative to the start of the clip before importing into Storyloom. SRT cues have passage timings. For use back in Resolve, check the SRT timecode against the target clip on import.

In the **Deliverable brief**, paste exact wording into **Required scripted text**. Drafting adds the original block once, even if the AI returns different wording or omits it. Use **Add to current script** to place the text yourself. To update that wording, edit the brief and apply it again. Required cards can be moved and given picture notes.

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

## Editor and viewer

The editor has Sources, Find the story, and Script & review, plus a separate blue Selects reel workspace. The script and persistent Viewer share one screen, with Play/Pause/Stop and previous/next-card controls. Opening a saved project goes directly to Script when it has a draft, otherwise Sources. Story suggestions and raw transcript export stay collapsed until needed. The two-column script has a drag handle, small move arrows, and a Tape control on each row. Audition a card directly, or open its source context to play and add nearby passages. The viewer plays each bite at normal speed. It waits for seeks to buffer and allows a short pause at a discontinuous cut.

## Portable build plan

The current `native/build/Storyloom.app` is a local development build. It uses the build Mac’s Python interpreter, Homebrew FFmpeg, and FFprobe. To test on another Apple silicon Mac now, follow the build steps on that Mac.

A portable build will need a bundled Python runtime, FFmpeg, FFprobe, the Nemotron runtime and models, and their license notices. It will use bundle-relative paths for the editor and batch exporters. Test the packaged app on a second Mac by relinking media, transcribing, saving and reopening a project, and exporting both Word and timeline XML.

Project files store source-media paths. When you move a project to another Mac, bring the source clips separately and relink them in **Sources** as needed.

## Project storage and saves

New Project asks for a name and location before adding source footage. The JSON project contains source links and metadata, transcripts and word timings, transcript marks, the brief, discovery pitches and editorial notes, the chosen pitch, draft prompt/reply state, cards, and word cuts. Source video is linked rather than copied. Close Project returns to the welcome screen with Save, Discard Changes, and Cancel available when needed. Sources can import and export native Storyloom transcript JSON and import clip-relative SRT. Native JSON retains voice groups, confirmed speaker labels, marks and word timings. Imports are saved in the project. Existing version-1 and version-2 projects remain readable; an empty version-2 project is valid for initial setup.

Save updates the current file atomically, with no Save dialog. Save As chooses a new file and makes it the current project. Source registration, completed transcription, and discovery results are saved automatically to the chosen project. Other editing changes show an unsaved indicator and can be saved with Command-S. Quitting with unsaved changes asks whether to save; quitting during a processing job asks the user to finish or cancel it first.

Processing uses a visible `Project Name.work` folder beside the project. Each job owns a unique scratch subfolder and deletes its audio/JSON intermediates on success, failure, or cancellation. The work root is removed when empty; unrelated files are preserved. A forced kill or power loss can leave this folder behind; remove it only when the app is closed. Projects cannot be switched while a job is active.

Storyloom does not create persistent transcription/media caches in Library. It uses macOS preferences for recent paths and AI preferences, Keychain for ChatGPT credentials, a nonpersistent WebKit store, and a small temporary ready/log directory while its local backend runs (removed on normal exit). Claude Code owns its own login/support files; Storyloom invokes it with tools disabled and no session persistence, from the project’s scratch folder.

## Transcription, duration and word editing

To transcribe part of a source, scrub the source video and choose **Set In at playhead**. The range runs through the end by default. Scrub again and choose **Set Out at playhead** to stop earlier. You can also type the In and Out times. **Through end** clears a marked Out.

**Transcribe locally** uses Nemotron 3.5 ASR and Nemotron 3 Diarization for English speech and timestamped speaker groups. Audio preparation shows measured progress. The progress bar stays active while Nemotron transcribes and groups speakers, since the CLI has no per-clip percentage. Cancel stops the subprocess and cleans its scratch folder. Completed transcription saves into the project and offers **Find the story**. Existing transcripts stay readable and do not need to be regenerated.

In **Sources**, the **Identify and review speakers** section lists the voice groups and puts **Suggest names from context** at the top. Storyloom proposes names locally when a group contains a clear self-introduction. **Suggest names from context** uses the selected AI provider after you approve sharing the source transcript for naming. Review the cited lines before applying a suggestion. Choose **Review in video** to audition passages from a voice group. If the clip starts with setup chatter, use **Review from** or **Use playhead** to focus speaker review and context-based name suggestions on later passages. The full transcript stays available. **Identify speaker at playhead** opens the matching passage and defaults to naming just that passage, which is useful when Nemotron has put different voices in one group. The name palette lists the speakers you’ve already identified, including names from other clips. You can also open the review by clicking a speaker chip in Sources or the script. Apply it to that voice in the current source, correct a single passage, or rename a confirmed name across the project. Voice groups are local to each transcription. Use the same confirmed name across clips to link an interviewee in the script and speaking-time totals. Use **Previous voice** and **Next voice** to work through a clip while the review stays open. Uncheck **Include in scripts** to keep a voice out of new story discovery, drafts, and AI selects. Named speakers are excluded across clips. Unnamed voice groups are excluded in their source. Existing scripts remain editable and the full transcript stays available for review.

Duration fields accept `2:30`, `2m 30s`, `1h 2m`, or `150` (plain numbers mean seconds). Stored timing remains numeric seconds.

**Strike selected words** marks an instant paper edit in the Audio column. It works with any selection, including old or imported transcripts. The marks appear in the app, HTML and Word. Playback keeps the recorded bite available for auditioning. Timeline XML removes fully struck words when the written passage matches saved word timings. The export rounds cuts to video frame boundaries. Strikes without a reliable timing match remain timeline markers for the editor. Undo with Command-Z. Previously saved timed cuts retain their playback and export behavior.

The Audio column shows short omitted transcript text inline with strikethrough. Larger jumps show `// [timecode]` before the next phrase, using clip-relative time when source timecode is unavailable. The HTML and Word scripts carry the same notation.

## Direct ChatGPT implementation

`backend/chatgpt_plan.py` implements OAuth Authorization Code + PKCE, one-time state and nonce validation, JWKS/RS256 identity checks, dynamic client registration, separate account/workspace records, refresh-token rotation, revocation, the account-specific model catalog, and streaming Responses calls. `native/Credentials.swift` accesses Keychain through stdin/stdout pipes; no credentials appear in process arguments, project files, browser storage or logs. The system browser receives the OpenAI authorization URL through the native bridge, not the editor page.

The provider uses only `https://api.openai.com/v1/models` and `/v1/responses` for model work. Every Responses call includes `store: false`, `stream: true`, a self-contained input array and developer instructions. It sends no system-role messages, temperature, output-token limit, previous response ID, unsupported tool capability or persistent conversation reference. Full story context is rebuilt from the current project. A response is accepted only after `response.completed`; partial output, interrupted streams and error events are rejected. Upstream HTTP status, error body/code and request ID are available in connection diagnostics. Sign-in without the plan-usage scope is retained but inference is disabled.

Canonical sources checked December 4, 2026: [sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in), [models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference), [preview limits](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations), [accounts and refresh](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions), [errors](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery), and [UI guidelines](https://developers.openai.com/siwc/ui-ux-guidelines).

Automated protocol tests use mocked responses. To exercise live account consent, model discovery, and inference, connect an account in **AI workflow**.

## Selects reel and ReVox suggestions

The blue **Selects reel** tab collects potentially useful bites independently of story discovery. **Find interesting bites** uses the selected AI provider and requests exact, consecutive eligible transcript passages with a title and editorial reason. It does not require a supported storyline. Manual ChatGPT prompt/reply handoff is also available. **Add marked favorites** and **Add to selects** on a source passage work without AI.

The gallery auditions bites in the same Viewer, supports inclusion/exclusion and source/suggested/custom ordering, and can add a bite to the story script. **Export selects XML** creates a separate file and a sequence named `Storyloom Selects`; File → Export includes the same action. The reel, inclusion flags, ordering and reasons are embedded in the project file. Source media remains linked.

Review written changes, speech splices, and uncertain words against the original recording. Storyloom links to ReVox as an optional editorial resource for difficult audio.


## Editing approach and draft recovery

The deliverable brief has **Editing approach**, shown again in the draft controls. Default **Radio-cut first** assumes an experienced editor can splice exact words, phrases and sentences and cover the picture. **Comfortable with phrase & sentence splices** and **Prefer continuous bites** are alternatives. This per-project choice is included in discovery and drafting prompts.

The draft contract accepts `word_spans` for partial-passage edits only where saved word timings agree with the recorded transcript. Word positions are 1-based and inclusive. The importer resolves those positions to real source times and rejects invented words, out-of-range spans or a cross-source word splice within one card. Separate adjacent cards can join source clips. Older sources without word timings remain usable for whole-passage splices; finer proposals are kept as edit notes rather than represented as completed media cuts.

If a draft’s quoted words and word indices disagree, Storyloom first tries to locate the exact quote in the cited passages. If it cannot locate the trim safely, it opens the full cited passages with a review note. Use **Open saved AI reply** to retry a saved reply locally.
