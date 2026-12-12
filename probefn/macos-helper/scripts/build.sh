#!/bin/sh
# Builds probefn-macos-helper for arm64 and x86_64 and stages both in the package layout under <out>/<process.arch>/.
# Usage: build.sh <out-dir>   (default: probefn/bare/macos-helper). Needs macOS with Xcode's toolchain.
# Each architecture is a separate release build, not a universal binary, so a consumer downloads only what it runs.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
package="$here/.."
out="${1:-$here/../../bare/macos-helper}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

build() { # <process.arch name> <swift arch name>
  node_arch="$1"
  swift_arch="$2"
  swift build -c release --package-path "$package" --arch "$swift_arch" --product probefn-macos-helper
  bin="$(swift build -c release --package-path "$package" --arch "$swift_arch" --show-bin-path)/probefn-macos-helper"
  found="$(lipo -archs "$bin")"
  if [ "$found" != "$swift_arch" ]; then
    echo "expected $swift_arch but $bin is $found" >&2
    exit 1
  fi
  if [ -L "$out/$node_arch" ]; then
    echo "$out/$node_arch is a symlink; refusing to stage into it" >&2
    exit 1
  fi
  mkdir -p "$out/$node_arch"
  rm -f "$out/$node_arch/probefn-macos-helper"
  cp "$bin" "$out/$node_arch/probefn-macos-helper"
  chmod 755 "$out/$node_arch/probefn-macos-helper"
  echo "$node_arch: $(lipo -archs "$out/$node_arch/probefn-macos-helper") $out/$node_arch/probefn-macos-helper"
}

build arm64 arm64
build x64 x86_64
