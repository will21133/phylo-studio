#!/usr/bin/env bash
# 用系统自带的 hdiutil 生成安装包（不依赖访达脚本）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/src-tauri/target/release/bundle/macos/Phylo Studio.app"
VERSION="$(node -p "require('$ROOT/package.json').version")"
OUT="$ROOT/src-tauri/target/release/bundle/dmg/Phylo Studio ${VERSION}.dmg"
[ -d "$APP" ] || { echo "找不到 $APP，请先运行 npx tauri build --bundles app"; exit 1; }
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"
hdiutil create -volname "Phylo Studio" -srcfolder "$STAGE" -ov -format UDZO -quiet "$OUT"
echo "$OUT"
