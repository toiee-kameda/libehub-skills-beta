#!/bin/bash
# sync-iwork-bridge.sh
# iwork-mcp-bridge（../iwork-mcp-bridge）の中継プログラムを、iWork プラグインに取り込む。
# プラグインは skills/iwork-mcp/bridge/bridge.mjs を node で起動して、
# Keynote・Numbers・Pages の MCP サーバーに接続する。
#
# ブリッジ側を直したら、このスクリプトで取り込み直してからコミットする。
# 取り込んだファイルは直接編集しない（次の取り込みで上書きされる）。
#
# 使い方:
#   bash scripts/sync-iwork-bridge.sh
#   BRIDGE_DIR=/path/to/iwork-mcp-bridge bash scripts/sync-iwork-bridge.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BETA_DIR="$(dirname "$SCRIPT_DIR")"
BRIDGE_DIR="${BRIDGE_DIR:-$(dirname "$BETA_DIR")/iwork-mcp-bridge}"
DEST="$BETA_DIR/skills/iwork-mcp/bridge"

if [ ! -f "$BRIDGE_DIR/src/bridge.mjs" ]; then
  echo "iwork-mcp-bridge が見つかりません: $BRIDGE_DIR" >&2
  echo "BRIDGE_DIR=/path/to/iwork-mcp-bridge を指定してください。" >&2
  exit 1
fi

echo "テストを実行..."
(cd "$BRIDGE_DIR" && npm test --silent >/dev/null)

mkdir -p "$DEST"
rm -f "$DEST"/*.mjs "$DEST"/*.json
cp "$BRIDGE_DIR"/src/*.mjs "$BRIDGE_DIR"/src/apps.json "$DEST/"
cp "$BRIDGE_DIR/LICENSE" "$DEST/LICENSE"
version="$(jq -r .version "$BRIDGE_DIR/package.json")"
printf '{ "version": "%s" }\n' "$version" > "$DEST/version.json"

echo "取り込みました（iwork-mcp-bridge v$version）:"
ls "$DEST"
