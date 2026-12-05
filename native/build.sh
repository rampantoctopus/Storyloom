#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
output=${1:-"$root/native/build"}
mkdir -p "$output"
output=$(cd "$output" && pwd)
app="$output/Storyloom.app"
contents="$app/Contents"
python=${STORYLOOM_PYTHON:-"$root/.venv/bin/python"}
if [ ! -x "$python" ]; then
  echo "Set STORYLOOM_PYTHON to the Python interpreter containing the prototype requirements." >&2
  exit 1
fi
mkdir -p "$contents/MacOS" "$contents/Resources/backend" "$output/module-cache"
/bin/sh "$root/native/prepare-nemotron.sh" "$root/native/build/nemotron" "$contents/Resources/nemotron"
xcrun swiftc -module-cache-path "$output/module-cache" -parse-as-library \
  -target "$(uname -m)-apple-macosx14.0" \
  "$root/native/Credentials.swift" "$root/native/Project.swift" "$root/native/Workbench.swift" "$root/native/Storyloom.swift" \
  -o "$contents/MacOS/Storyloom"
xcrun swiftc -module-cache-path "$output/module-cache" "$root/native/Icon.swift" -o "$output/make-icon"
"$output/make-icon" "$output/Storyloom.iconset"
iconutil -c icns "$output/Storyloom.iconset" -o "$contents/Resources/Storyloom.icns"
cp "$root/backend/chatgpt_plan.py" "$root/backend/chatgpt-mark.svg" "$root/backend/transcription.py" "$root/backend/editor-model.js" "$root/backend/brand.svg" "$contents/Resources/backend/"
cp "$root/backend/native_export.py" "$root/backend/nle_xml.py" "$root/backend/paper_timeline.py" "$root/backend/script_docx.py" \
  "$root/backend/standalone.py" "$root/backend/standalone.html" "$contents/Resources/backend/"
"$python" -B - "$contents/Info.plist" "$python" <<'PY'
import plistlib
import sys

with open(sys.argv[1], "wb") as output:
    plistlib.dump({
        "CFBundleExecutable": "Storyloom",
        "CFBundleIdentifier": "com.rampantoctopus.storyloom.preview",
        "CFBundleName": "Storyloom",
        "CFBundleIconFile": "Storyloom",
        "NSHumanReadableCopyright": "Storyloom by RampantOctopus",
        "CFBundlePackageType": "APPL",
        "CFBundleVersion": "8",
        "CFBundleShortVersionString": "0.3.5",
        "LSMinimumSystemVersion": "14.0",
        "NSHighResolutionCapable": True,
        "StoryloomPython": sys.argv[2],
    }, output)
PY
cp "$root/LICENSE" "$root/THIRD_PARTY_NOTICES.md" "$contents/Resources/"
codesign --force --sign - "$app"
printf '%s\n' "$app"
