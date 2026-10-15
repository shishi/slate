# 同梱フォントの配布元とライセンス

Slate は、画面・Markdown 本文用の日本語フォントと、コード用の等幅フォントを同梱します。
端末へのフォントインストールは不要です。
以下の全書体に SIL Open Font License 1.1 を適用します。
著作権表示とライセンス本文はリンク先の原文を参照してください。

| 書体 | 同梱する版・ウェイト | 配布元 | ライセンス原文 |
| --- | --- | --- | --- |
| Noto Sans JP | 可変、100–900 | Google Fonts | [OFL](notosansjp-OFL.txt) |
| Noto Serif JP | 可変、200–900 | Google Fonts | [OFL](notoserifjp-OFL.txt) |
| BIZ UDPGothic | Regular・Bold | Google Fonts | [OFL](bizudpgothic-OFL.txt) |
| BIZ UDPMincho | Regular・Bold | Google Fonts | [OFL](bizudpmincho-OFL.txt) |
| NOTONOTO | v0.0.3 通常版、Regular・Bold | [公式リリース](https://github.com/yuru7/NOTONOTO/releases/tag/v0.0.3) | [ライセンス](NOTONOTO-LICENSE.txt) |
| UDEV Gothic NF | v2.2.0 NF 版、Regular・Bold | [公式リリース](https://github.com/yuru7/udev-gothic/releases/tag/v2.2.0) | [ライセンス](UDEVGothic-LICENSE.txt) |

Google Fonts は commit [`bd8f81ddb5c74d5c8897b36ad88b440266245103`](https://github.com/google/fonts/tree/bd8f81ddb5c74d5c8897b36ad88b440266245103/ofl) の
`notosansjp`、`notoserifjp`、`bizudpgothic`、`bizudpmincho` を使用します。
等幅書体は `NOTONOTO_v0.0.3.zip` と `UDEVGothic_NF_v2.2.0.zip` の半角 1：全角 2 の版です。

## 配布形式

元の TTF を Google WOFF2 1.0.2 の `woff2_compress` で WOFF2 に圧縮しています。
文字の間引きと、字形・名前・メタデータの編集は行いません。
圧縮済みファイルは `apps/web/src/fonts/` にあり、`apps/web/src/fonts.css` が読み込みとウェイトを定義します。
通常のビルドでフォントの再取得・再変換は不要です。

全ファイルの合計は 31,993,116 バイトです。
アプリのオフライン起動用キャッシュに全書体を含めます。
最大の Noto Serif JP が約 5.7 MiB のため、キャッシュ対象のファイル上限は 6 MiB です。

画面での選択方法は[操作ガイドのフォント設定](../../../../docs/user-guide.md#この端末の表示とエディター)に記載しています。
