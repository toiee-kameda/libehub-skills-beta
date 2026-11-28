#!/bin/bash
# promote.sh
# β版（このリポジトリ）の内容を本番リポジトリ libehub-skills に反映する。
#
# やること:
#   1. β版の marketplace.json を検証
#   2. skills/ を本番へ同期（本番にしか無いスキルは削除される）
#   3. marketplace.json を本番用に変換して書き出す
#        - マーケットプレイス名・プラグイン名の "-beta" を外す
#        - displayName の「（β版）」、description の「【β版・テスト用】」を外す
#        - URL の libehub-skills-beta を libehub-skills に戻す
#   4. 本番側で検証し、差分を表示する
#
# コミットと push はしない。差分を確認してから本番リポジトリで行う
# （本番の pre-commit フックが releases/*.skill を再ビルドする）。
#
# 使い方:
#   bash scripts/promote.sh              # 全スキルを反映
#   STABLE_DIR=/path/to/libehub-skills bash scripts/promote.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BETA_DIR="$(dirname "$SCRIPT_DIR")"
STABLE_DIR="${STABLE_DIR:-$(dirname "$BETA_DIR")/libehub-skills}"

if [ ! -f "$STABLE_DIR/.claude-plugin/marketplace.json" ]; then
  echo "本番リポジトリが見つかりません: $STABLE_DIR" >&2
  echo "STABLE_DIR=/path/to/libehub-skills を指定してください。" >&2
  exit 1
fi

# 本番側に未コミットの skills/ や marketplace.json の変更があると、上書きで失われる
if [ -n "$(git -C "$STABLE_DIR" status --porcelain -- skills .claude-plugin)" ]; then
  echo "本番リポジトリの skills/ または .claude-plugin/ に未コミットの変更があります。" >&2
  echo "先にコミットするか退避してから実行してください。" >&2
  git -C "$STABLE_DIR" status --short -- skills .claude-plugin >&2
  exit 1
fi

echo "1/4 β版を検証..."
(cd "$BETA_DIR" && claude plugin validate .)

echo "2/4 skills/ を本番へ同期..."
rsync -a --delete --exclude '.DS_Store' "$BETA_DIR/skills/" "$STABLE_DIR/skills/"

echo "3/4 marketplace.json を本番用に変換..."
tmp="$(mktemp)"
jq '
  .name |= sub("-beta$"; "")
  | .description |= sub("^【β版・テスト用】"; "")
  | (.. | strings) |= gsub("github.com/toiee-kameda/libehub-skills-beta"; "github.com/toiee-kameda/libehub-skills")
  | .plugins |= map(
      .name |= sub("-beta$"; "")
      | .displayName |= sub("（β版）$"; "")
    )
' "$BETA_DIR/.claude-plugin/marketplace.json" > "$tmp"

# 変換漏れ（β表記の残り）がないか確認
if grep -nE -- '-beta|β' "$tmp"; then
  echo "本番用 marketplace.json にβ表記が残っています。上の行を確認してください。" >&2
  rm -f "$tmp"
  exit 1
fi
mv "$tmp" "$STABLE_DIR/.claude-plugin/marketplace.json"

echo "4/4 本番を検証..."
(cd "$STABLE_DIR" && claude plugin validate .)

echo
echo "反映しました。本番リポジトリの差分:"
git -C "$STABLE_DIR" status --short -- skills .claude-plugin
echo
echo "次の手順（本番リポジトリで）:"
echo "  cd \"$STABLE_DIR\""
echo "  git diff                      # 内容を確認"
echo "  git add skills .claude-plugin && git commit   # releases/ は pre-commit で再ビルド"
echo "  git push"
