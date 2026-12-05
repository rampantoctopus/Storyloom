# Storyloom source guide

| Area | Source files |
| --- | --- |
| macOS app, menus, and separate script preview | [Storyloom.swift](native/Storyloom.swift) |
| Editor window, local backend lifecycle, and native file actions | [Workbench.swift](native/Workbench.swift) |
| Project loading, media references, playback, and native exports | [Project.swift](native/Project.swift) |
| Keychain access for AI connections | [Credentials.swift](native/Credentials.swift) |
| Sources, story discovery, script editor, and selects reel | [standalone.html](backend/standalone.html), [editor-model.js](backend/editor-model.js) |
| Local routes for media, projects, AI, and exports | [standalone.py](backend/standalone.py) |
| Local transcription, word timestamps, and speaker grouping | [transcription.py](backend/transcription.py) |
| Direct ChatGPT account connection | [chatgpt_plan.py](backend/chatgpt_plan.py) |
| Timeline XML and Word export | [nle_xml.py](backend/nle_xml.py), [paper_timeline.py](backend/paper_timeline.py), [script_docx.py](backend/script_docx.py), [native_export.py](backend/native_export.py) |
| App assembly, icon, and pinned transcription dependencies | [build.sh](native/build.sh), [Icon.swift](native/Icon.swift), [prepare-nemotron.sh](native/prepare-nemotron.sh) |

The Swift app hosts the web editor in WebKit and launches its Python backend on a private loopback port. FFmpeg extracts the selected audio track into a temporary folder beside the project. Nemotron returns timed transcript passages and voice groups. Storyloom saves those results with the project and cleans the temporary processing files.

## Run the standalone app tests

After installing the [build dependencies](native/README.md), run these commands from the repository root with Node.js installed for the JavaScript tests:

```sh
.venv/bin/python -m pytest tests/test_standalone.py tests/test_transcription.py tests/test_chatgpt_plan.py tests/test_nle_xml.py tests/test_paper_timeline.py
node --test tests/editor-model.test.js
```

The provider tests use mocked responses. Live AI requests require your own provider connection.
