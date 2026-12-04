#!/bin/sh
set -eu

if [ "$(uname -m)" != arm64 ]; then
  echo "Storyloom’s bundled Nemotron runtime requires Apple silicon." >&2
  exit 1
fi

cache=$1
bundle=$2
version=0.3.1
package="nemo-speech-$version-macos-aarch64-metal"
runtime="$cache/$package"
model_cache="$cache/models"
mkdir -p "$cache" "$bundle/models"
if [ ! -x "$runtime/bin/nemo-speech" ]; then
  download=$(mktemp -d "$cache/download.XXXXXX")
  trap 'rm -rf "$download"' EXIT
  curl -fLsS --retry 2 "https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v$version/$package.tar.gz" \
    -o "$download/$package.tar.gz"
  printf '%s  %s\n' 97f776f7dfb2c17c591105b1fab5125908ce7ac235d8d34fe0193e47595df326 \
    "$download/$package.tar.gz" | shasum -a 256 -c
  tar -xzf "$download/$package.tar.gz" -C "$cache"
fi

# NVIDIA's pinned model index verifies both downloads. Keep the cache in the
# development workspace and supply explicit local model paths at runtime.
NEMO_SPEECH_MODEL_DIR="$model_cache" "$runtime/bin/nemo-speech" pull nemotron-3.5
NEMO_SPEECH_MODEL_DIR="$model_cache" "$runtime/bin/nemo-speech" pull nemotron-3-diarization
asr_repo=nemotron-3.5-asr-streaming-0.6b
asr_revision=1c8deaecc64b91f034d73e08dd8b64625eb3395d
diar_repo=Nemotron-3-Diarization
diar_revision=f667ed73aee57d40cc39428eb768b4fd87a0a29e
for pair in "$asr_repo/$asr_revision" "$diar_repo/$diar_revision"; do
  repo=${pair%%/*}
  file="$repo.q8_0.gguf"
  model="$model_cache/nvidia/$pair/$file"
  ln -sfn "nvidia/$pair/$file" "$model_cache/$file"
  if ! cmp -s "$model" "$bundle/models/$file"; then
    cp -c "$model" "$bundle/models/$file"
  fi
  if [ ! -s "$cache/$repo.MODEL-CARD.md" ]; then
    curl -fLsS --retry 2 "https://huggingface.co/nvidia/$repo/resolve/${pair#*/}/README.md" -o "$cache/$repo.MODEL-CARD.md.download"
    mv "$cache/$repo.MODEL-CARD.md.download" "$cache/$repo.MODEL-CARD.md"
  fi
  cp "$cache/$repo.MODEL-CARD.md" "$bundle/models/"
done
license=LICENSE.OpenMDW-1.1
if [ ! -s "$cache/$license" ]; then
  curl -fLsS --retry 2 "https://raw.githubusercontent.com/OpenMDW/OpenMDW/main/1.1/$license" -o "$cache/$license.download"
  mv "$cache/$license.download" "$cache/$license"
fi
cp "$cache/$license" "$bundle/models/"
mkdir -p "$bundle/$package"
ditto "$runtime/bin" "$bundle/$package/bin"
ditto "$runtime/lib" "$bundle/$package/lib"
ditto "$runtime/share" "$bundle/$package/share"
