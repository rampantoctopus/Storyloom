# Storyloom

Storyloom is an open-source macOS app for turning interview footage into a two-column paper edit. Use it to organize source transcripts, develop a story, audition bites, and hand a script and optional timeline to an editor.

## What you can do

- **Transcribe and identify speakers.** Mark a range from the source playhead and transcribe English interview audio on your Mac with Nemotron, or import Premiere clip JSON and other timed transcripts. Review detected voice groups, confirm suggested names, and exclude crew or other voices from new AI drafts.
- **Find and shape a story.** Develop pitches and draft a script with your chosen AI provider. Rearrange cards, audition any bite in the built-in viewer, and mark proposed word cuts with strikethrough.
- **Build a selects reel.** Collect and audition useful bites independently of the story. Bring them into the script or export a separate timeline.
- **Hand off the edit.** Export the script as Word or HTML. Timeline XML applies strikes with matching word timings and flags other strikes for the editor.

Storyloom saves transcripts, pitches, speaker names, the script, and selects in one project file. Source media stays linked where you keep it. Local transcription, manual editing, playback, and export work without an AI account.

## Build on Apple silicon

Install Xcode, Python 3, and Homebrew. From the repository root:

```sh
brew install ffmpeg
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/requirements.txt
native/build.sh
open native/build/Storyloom.app
```

The first build downloads about 810 MiB of transcription and speaker-grouping models. The development app uses the Python and media tools installed on the build Mac. See the [macOS guide](native/README.md) for project storage, AI setup, and exports, or the [source guide](CODE_FILES.md) for the code layout and tests.

## License

Storyloom is licensed under [GPL-3.0-only](LICENSE). Bundled dependencies and service marks are covered by the [third-party notices](THIRD_PARTY_NOTICES.md).
