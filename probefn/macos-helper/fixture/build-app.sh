#!/bin/sh
# Builds ProbeFnFixture.app (bundle id dev.probefn.fixture) next to this script.
set -eu
cd "$(dirname "$0")"
swift build -c release
bin="$(swift build -c release --show-bin-path)/ProbeFnFixture"
app="ProbeFnFixture.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$bin" "$app/Contents/MacOS/ProbeFnFixture"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.probefn.fixture</string>
  <key>CFBundleName</key><string>ProbeFnFixture</string>
  <key>CFBundleExecutable</key><string>ProbeFnFixture</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
PLIST
codesign --force --sign - "$app" >/dev/null 2>&1 || true
echo "built $PWD/$app"
