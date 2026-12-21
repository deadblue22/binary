#!/usr/bin/env bash
# Renders Resources/AppIcon.icns, the Mac icon the Electron client
# (client-electron/scripts/package-mac.mjs) badges and uses. The iOS icon:
#   swift scripts/make-icon.swift --ios iOS/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png
set -euo pipefail
cd "$(dirname "$0")/.."
TMP=$(mktemp -d)
swift scripts/make-icon.swift "$TMP/AppIcon.iconset"
iconutil -c icns "$TMP/AppIcon.iconset" -o Resources/AppIcon.icns
rm -rf "$TMP"
echo "wrote Resources/AppIcon.icns"
