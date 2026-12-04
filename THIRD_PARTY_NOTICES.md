# Third-party notices

Storyloom’s own code and original branding are GPL-3.0-only, as requested by the project owner. The full GNU GPL version 3 is in LICENSE. No OpenAI DevKit implementation code is incorporated.

## ChatGPT sign-in mark

`backend/chatgpt-mark.svg` is the unmodified official `assets/brand/chatgpt-button-white-21.svg` from OpenAI’s Sign in with ChatGPT DevKit, downloaded December 4, 2026. Source: https://github.com/openai/sign-in-with-chatgpt-devkit/blob/main/assets/brand/chatgpt-button-white-21.svg

SHA-256: `568ce2e8701934856aaafc0ed1c3d0300f6c2ff384d0ae743dd1dea08570e12c`.

OpenAI’s names and marks remain OpenAI’s property and are used to identify its sign-in service. They are not relicensed under Storyloom’s GPL. Follow the official asset and brand guidance: https://github.com/openai/sign-in-with-chatgpt-devkit/blob/main/assets/README.md and https://openai.com/brand/.

## Runtime and media tools

This development app refers to separately installed Python packages, FFmpeg and FFprobe. Those dependencies retain their own licenses. A portable distribution must include the applicable dependency license texts/notices and meet any source-distribution obligations for its chosen media-tool builds. Runtime dependency versions are declared in backend/requirements.txt; the portable packaging milestone will record the exact bundled versions and notices.

## Local Nemotron transcription

The Apple silicon build includes NVIDIA NeMo-Speech.cpp v0.3.1. The runtime's Apache 2.0 notice and third-party notices accompany it under its own share/licenses directory. Source and release: https://github.com/NVIDIA/NeMo-Speech.cpp/tree/v0.3.1.

The NVIDIA Nemotron 3.5 ASR Streaming 0.6B and Nemotron 3 Diarization GGUF weights are distributed separately from Storyloom's code under OpenMDW-1.1. Their license and pinned model cards accompany them in the bundle. Sources: https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b and https://huggingface.co/nvidia/Nemotron-3-Diarization.
