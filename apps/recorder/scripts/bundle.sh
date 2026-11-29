#!/usr/bin/env bash
# Builds "build/Breakdown Recorder.app" (design.md decision 1): a release
# build of the SwiftPM executable wrapped in a bundle with the Info.plist
# usage strings macOS needs before it will grant microphone and system
# audio access. Signs with RECORDER_SIGN_IDENTITY (default "Breakdown
# Recorder Local", made once by make-signing-identity.sh) when that
# identity exists, so permission grants survive rebuilds; otherwise signs
# ad hoc, and macOS will ask for permissions again after every rebuild.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
identity="${RECORDER_SIGN_IDENTITY:-Breakdown Recorder Local}"
app="$here/build/Breakdown Recorder.app"

cd "$here"
swift build -c release
bin="$(swift build -c release --show-bin-path)"

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$bin/BreakdownRecorder" "$app/Contents/MacOS/BreakdownRecorder"
cp "$here/scripts/Info.plist" "$app/Contents/Info.plist"
# SwiftPM resource bundles (WhisperKit's dependencies ship some) sit next to the binary.
for bundle in "$bin"/*.bundle; do
  [ -e "$bundle" ] && cp -R "$bundle" "$app/Contents/Resources/"
done

if security find-identity -p codesigning | grep -q "\"$identity\""; then
  codesign --force --deep --sign "$identity" "$app"
  echo "signed with \"$identity\""
else
  codesign --force --deep --sign - "$app"
  echo "signed ad hoc (no \"$identity\" identity; run scripts/make-signing-identity.sh to keep permissions across rebuilds)"
fi
echo "built $app"
