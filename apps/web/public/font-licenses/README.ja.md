# 同梱フォントの配布元とライセンス

[English](README.md) | 日本語

同梱する 6 書体の配布条件は SIL Open Font License 1.1 です。各行のリンクに著作権表示とライセンス原文があります。

| 書体           | 同梱する版・ウェイト         | 配布元                                                                   | ライセンス原文                       |
| -------------- | ---------------------------- | ------------------------------------------------------------------------ | ------------------------------------ |
| Noto Sans JP   | 可変、100〜900               | Google Fonts                                                             | [OFL](notosansjp-OFL.txt)            |
| Noto Serif JP  | 可変、200〜900               | Google Fonts                                                             | [OFL](notoserifjp-OFL.txt)           |
| BIZ UDPGothic  | Regular・Bold                | Google Fonts                                                             | [OFL](bizudpgothic-OFL.txt)          |
| BIZ UDPMincho  | Regular・Bold                | Google Fonts                                                             | [OFL](bizudpmincho-OFL.txt)          |
| NOTONOTO       | v0.0.3 通常版、Regular・Bold | [公式リリース](https://github.com/yuru7/NOTONOTO/releases/tag/v0.0.3)    | [ライセンス](NOTONOTO-LICENSE.txt)   |
| UDEV Gothic NF | v2.2.0 NF 版、Regular・Bold  | [公式リリース](https://github.com/yuru7/udev-gothic/releases/tag/v2.2.0) | [ライセンス](UDEVGothic-LICENSE.txt) |

Google Fonts は commit [`bd8f81ddb5c74d5c8897b36ad88b440266245103`](https://github.com/google/fonts/tree/bd8f81ddb5c74d5c8897b36ad88b440266245103/ofl) にある `notosansjp`・`notoserifjp`・`bizudpgothic`・`bizudpmincho` を使用します。
等幅書体は `NOTONOTO_v0.0.3.zip` と `UDEVGothic_NF_v2.2.0.zip` の半角と全角の幅が 1 対 2 の版です。

## 配布形式

元の TTF を Google WOFF2 1.0.2 の `woff2_compress` で圧縮しました。収録文字・字形・書体名・メタデータは元のままです。
リポジトリーには WOFF2 を同梱しています。書体とウェイトの対応は `apps/web/src/fonts.css` にあります。
