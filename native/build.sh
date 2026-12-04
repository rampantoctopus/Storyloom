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
xcrun swiftc -module-cache-path "$output/module-cache" -parse-as-library \
  -target "$(uname -m)-apple-macosx14.0" \
  "$root/native/Project.swift" "$root/native/Storyloom.swift" \
  -o "$contents/MacOS/Storyloom"
cp "$root/backend/native_export.py" "$root/backend/nle_xml.py" "$root/backend/standalone.py" "$contents/Resources/backend/"
"$python" -B - "$contents/Info.plist" "$python" <<'PY'
import plistlib
import sys

with open(sys.argv[1], "wb") as output:
    plistlib.dump({
        "CFBundleExecutable": "Storyloom",
        "CFBundleIdentifier": "com.rampantoctopus.storyloom.preview",
        "CFBundleName": "Storyloom",
        "CFBundlePackageType": "APPL",
        "CFBundleVersion": "1",
        "CFBundleShortVersionString": "0.1",
        "LSMinimumSystemVersion": "14.0",
        "NSHighResolutionCapable": True,
        "StoryloomPython": sys.argv[2],
    }, output)
PY
codesign --force --sign - "$app"
printf '%s\n' "$app"
