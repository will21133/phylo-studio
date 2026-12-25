#!/usr/bin/env bash
# 下载并安装分析引擎到 engines/ 文件夹（不需要管理员权限）
#   IQ-TREE：从官方 GitHub 发布页下载预编译版本
#   MAFFT：从官方网站下载源码并编译（需要 make 和 C 编译器）
set -euo pipefail
IQTREE_VERSION="${IQTREE_VERSION:-3.1.4}"
MAFFT_VERSION="${MAFFT_VERSION:-7.525}"
TRIMAL_VERSION="${TRIMAL_VERSION:-1.5.1}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENG="$ROOT/engines"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$ENG"

os="$(uname -s)"; arch="$(uname -m)"
case "$os-$arch" in
  Darwin-arm64) iq="iqtree-$IQTREE_VERSION-macOS-arm.zip"; tr="trimAl_MacOS_aarch64" ;;
  Darwin-x86_64) iq="iqtree-$IQTREE_VERSION-macOS-intel.zip"; tr="trimAl_MacOS_x86-64" ;;
  Linux-aarch64) iq="iqtree-$IQTREE_VERSION-Linux-arm.tar.gz"; tr="trimAl_Linux_aarch64" ;;
  Linux-x86_64) iq="iqtree-$IQTREE_VERSION-Linux-intel.tar.gz"; tr="trimAl_Linux_x86-64" ;;
  *) echo "暂不支持自动安装：$os $arch。请手动安装 IQ-TREE 和 MAFFT 并放到 PATH 中。"; exit 1 ;;
esac

echo "→ 下载 IQ-TREE $IQTREE_VERSION ($iq)"
curl -fsSL -o "$WORK/$iq" "https://github.com/iqtree/iqtree3/releases/download/v$IQTREE_VERSION/$iq"
cd "$WORK"
case "$iq" in *.zip) unzip -q "$iq" ;; *) tar xzf "$iq" ;; esac
bin="$(find "$WORK" -type f -name 'iqtree3' -path '*/bin/*' | head -1)"
cp "$bin" "$ENG/iqtree3"; chmod +x "$ENG/iqtree3"
xattr -d com.apple.quarantine "$ENG/iqtree3" 2>/dev/null || true
"$ENG/iqtree3" --version | head -1

echo "→ 下载并编译 MAFFT $MAFFT_VERSION"
curl -fsSL -o "$WORK/mafft.tgz" "https://mafft.cbrc.jp/alignment/software/mafft-$MAFFT_VERSION-without-extensions-src.tgz"
tar xzf "$WORK/mafft.tgz" -C "$WORK"
# MAFFT 的 Makefile 不支持带空格的路径，所以先装到临时目录再复制
( cd "$WORK/mafft-$MAFFT_VERSION-without-extensions/core" && make PREFIX="$WORK/mafft-inst" -j4 && make PREFIX="$WORK/mafft-inst" install ) >"$WORK/mafft-build.log" 2>&1 || { tail -20 "$WORK/mafft-build.log"; echo "MAFFT 编译失败，请检查是否安装了 make 和 C 编译器（macOS：xcode-select --install）。"; exit 1; }
rm -rf "$ENG/mafft"; mkdir -p "$ENG/mafft"
cp -R "$WORK/mafft-inst/bin" "$WORK/mafft-inst/libexec" "$ENG/mafft/"
# MAFFT 安装时建的这两个链接指向临时目录，改成相对路径，否则临时目录删除后链接失效、打包失败
for n in mafft-distance mafft-profile; do ln -sf "../libexec/mafft/$n" "$ENG/mafft/bin/$n"; done
if [ -n "$(find -L "$ENG/mafft" -type l)" ]; then echo "MAFFT 中有失效的链接："; find -L "$ENG/mafft" -type l; exit 1; fi
MAFFT_BINARIES="$ENG/mafft/libexec/mafft" "$ENG/mafft/bin/mafft" --version 2>&1 | head -1
echo "→ 下载 trimAl $TRIMAL_VERSION ($tr)"
curl -fsSL -o "$WORK/trimal.zip" "https://github.com/inab/trimal/releases/download/v$TRIMAL_VERSION/$tr.zip"
unzip -q -o "$WORK/trimal.zip" -d "$WORK/trimal"
tb="$(find "$WORK/trimal" -type f -name trimal | head -1)"
cp "$tb" "$ENG/trimal"; chmod +x "$ENG/trimal"
xattr -d com.apple.quarantine "$ENG/trimal" 2>/dev/null || true
"$ENG/trimal" --version | head -1
echo "✓ 引擎已安装到 $ENG"
