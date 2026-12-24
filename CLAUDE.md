# libehub-skills-beta

本番リポジトリ [libehub-skills](https://github.com/toiee-kameda/libehub-skills) の**β版（テスト用）**。スキルはまずここで作り・直し、Claude チャット（Cowork）で実際に使って確認してから本番へ反映する。

Claude Code 用ではなく、Claude チャット（Desktop App / claude.ai / Cowork）で使うスキルの開発場所。スキルの書き方の規約は本番リポジトリの CLAUDE.md に従う。

## 原則

- **変更は必ずこのリポジトリから始める。** 本番リポジトリの `skills/` と `.claude-plugin/marketplace.json` を直接編集しない（次の反映で上書きされる）
- 本番との違いは `marketplace.json` の表記だけにする:
  - マーケットプレイス名・プラグイン名の末尾に `-beta`
  - displayName の末尾に `（β版）`、description の先頭に `【β版・テスト用】`
  - URL は `libehub-skills-beta`
- 新しいプラグインを追加するときも、この表記ルールに従って書く（`scripts/promote.sh` がこの規則で本番用に変換する）
- `releases/*.skill` はこのリポジトリでは作らない（本番の pre-commit フックが作る）

## コマンド

```bash
claude plugin validate .      # marketplace.json とスキルを検証
bash scripts/promote.sh       # 本番リポジトリ（../libehub-skills）へ反映。コミットはしない
bash scripts/sync-iwork-bridge.sh   # ../iwork-mcp-bridge の中継プログラムを skills/iwork-mcp/bridge/ に取り込む
```

## iWork プラグイン

`libehub-iwork-beta` は、同梱の中継プログラム `skills/iwork-mcp/bridge/bridge.mjs`（iwork-mcp-bridge）を `node` で起動して Keynote・Numbers・Pages に接続する。`bridge/` の中は直接編集せず、`../iwork-mcp-bridge/src/` を直してから `sync-iwork-bridge.sh` で取り込む。

## ディレクトリ構成

```
.claude-plugin/marketplace.json   # β版のマーケットプレイス定義
skills/<name>/SKILL.md            # スキルのソース（本番と同じ構成）
scripts/promote.sh                # 本番への反映スクリプト
scripts/sync-iwork-bridge.sh      # iWork 中継プログラムの取り込みスクリプト
```
