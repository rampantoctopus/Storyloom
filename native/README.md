# Storyloom macOS preview

Build on macOS 14 or later with Xcode and the Python environment used by the browser prototype.

```sh
native/build.sh
open native/build/Storyloom.app
```

The build uses `.venv/bin/python` by default. Set `STORYLOOM_PYTHON` to an absolute interpreter path if needed. Install the dependencies in `backend/requirements.txt`. XML export also uses the prototype's FFprobe configuration. Set `RUFFCUT_FFPROBE` when launching the app from a shell if FFprobe is installed outside the default Homebrew path. No browser server needs to be running.

Open a saved Storyloom project JSON. The preview shows its sources and two-column script. Use **Play Script**, or right-click a row to play from it. Relinks in this preview apply to the open review session. Continue creating, editing, and saving projects in the browser prototype.

```sh
native/build/Storyloom.app/Contents/MacOS/Storyloom --export input.project.json output.xml
```

XML export shares the browser prototype's exporter and requires a common frame rate across used sources. The app is an ad hoc signed local build that uses the selected Python installation.
