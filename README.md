# libehub-skills-beta

リベハブ スキル集の **β版（テスト用）マーケットプレイス** です。
一般公開版は [libehub-skills](https://github.com/toiee-kameda/libehub-skills) をご利用ください。

ここにあるスキルは開発中で、予告なく変わったり壊れたりします。

## 開発の流れ

1. **作る・直す**: このリポジトリの `skills/` を編集し、`claude plugin validate .` で検証する
2. **β版を配信する**: commit して push する
3. **チャットで試す**: Claude のプラグイン設定で β版マーケットプレイスを更新し、Cowork やチャットで実際に使う
   - 同じスキルの本番版も有効になっていると、どちらが起動するか分からなくなる。**試している間は本番版のプラグインを無効にする**
4. **本番に反映する**: `bash scripts/promote.sh` を実行し、本番リポジトリ（`../libehub-skills`）で差分を確認してから commit と push をする

## はじめに一度だけ（テスト環境）

Claude（Desktop App / claude.ai）のプラグイン設定で、マーケットプレイスとして
`toiee-kameda/libehub-skills-beta` を追加し、`（β版）` の付いたプラグインをインストールする。
