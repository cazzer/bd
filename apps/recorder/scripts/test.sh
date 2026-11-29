#!/usr/bin/env bash
# swift test for RecorderCore. With only the Command Line Tools installed,
# SwiftPM does not load the swift-testing macro plugin on its own, so it is
# passed explicitly when that is the toolchain in use.
set -euo pipefail
cd "$(dirname "$0")/.."
plugin="$(xcode-select -p)/usr/lib/swift/host/plugins/testing/libTestingMacros.dylib"
if [ -f "$plugin" ] && [[ "$(xcode-select -p)" == *CommandLineTools* ]]; then
  exec swift test -Xswiftc -load-plugin-library -Xswiftc "$plugin" "$@"
fi
exec swift test "$@"
