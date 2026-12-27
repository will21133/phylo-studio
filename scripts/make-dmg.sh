#!/usr/bin/env bash
# 用系统自带的 hdiutil 生成安装包（不依赖访达脚本）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/src-tauri/target/release/bundle/macos/Phylo Studio.app"
VERSION="$(node -p "require('$ROOT/package.json').version")"
OUT="$ROOT/src-tauri/target/release/bundle/dmg/Phylo-Studio_${VERSION}_$(uname -m).dmg"
[ -d "$APP" ] || { echo "找不到 $APP，请先运行 npx tauri build --bundles app"; exit 1; }
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp -R "$APP" "$STAGE/"
# Seal the whole app with an ad hoc signature. Without it macOS calls a downloaded app "damaged" and offers no way to open it.
SEALED="$STAGE/$(basename "$APP")"
codesign --force --sign - "$SEALED"
codesign --verify --deep --strict "$SEALED"
ln -s /Applications "$STAGE/Applications"
mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"
# hdiutil 在 GitHub 的机器上偶尔报“资源忙”，重试几次
for i in 1 2 3 4 5; do
  hdiutil create -volname "Phylo Studio" -srcfolder "$STAGE" -ov -format UDZO -quiet "$OUT" && break
  [ "$i" = 5 ] && exit 1
  sleep 10
done
echo "$OUT"
