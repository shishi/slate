# 同梱フォント

Slate は以下のフォントを同梱します。各フォントのライセンスは SIL Open Font License 1.1 です。
著作権表示とライセンス本文は、このディレクトリーの各ファイルに保持しています。

| フォント | 配布元・版 | ライセンス |
| --- | --- | --- |
| NOTONOTO | [v0.0.3](https://github.com/yuru7/NOTONOTO/releases/tag/v0.0.3)、通常版、Regular・Bold | [本文](NOTONOTO-LICENSE.txt) |
| UDEV Gothic NF | [v2.2.0](https://github.com/yuru7/udev-gothic/releases/tag/v2.2.0)、NF 版、Regular・Bold | [本文](UDEVGothic-LICENSE.txt) |
| Noto Sans JP | Google Fonts、可変ウェイト 100–900 | [本文](notosansjp-OFL.txt) |
| Noto Serif JP | Google Fonts、可変ウェイト 200–900 | [本文](notoserifjp-OFL.txt) |
| BIZ UDPGothic | Google Fonts、Regular・Bold | [本文](bizudpgothic-OFL.txt) |
| BIZ UDPMincho | Google Fonts、Regular・Bold | [本文](bizudpmincho-OFL.txt) |

Google Fonts の取得元は commit
[`bd8f81ddb5c74d5c8897b36ad88b440266245103`](https://github.com/google/fonts/tree/bd8f81ddb5c74d5c8897b36ad88b440266245103/ofl)
の `notosansjp`、`notoserifjp`、`bizudpgothic`、`bizudpmincho` です。
NOTONOTO は `NOTONOTO_v0.0.3.zip`、UDEV Gothic NF は `UDEVGothic_NF_v2.2.0.zip` を使用します。
等幅フォントは半角 1：全角 2 の版です。NOTONOTO の公式配布には NF 版がありません。

元の TTF ファイルを Google WOFF2 1.0.2 の `woff2_compress` で圧縮しています。
文字の間引き、字形、名前、メタデータの編集は行っていません。
圧縮済みファイルは `apps/web/src/fonts/`、ウェイトと読み込みの指定は `apps/web/src/fonts.css` にあります。
通常のアプリビルドでフォントを再取得・再変換する必要はありません。

フォントは合計 31,993,116 バイトです。オフライン起動用のキャッシュに全書体を含めます。
最大ファイルの Noto Serif JP が約 5.7 MiB のため、キャッシュ対象のファイルサイズ上限は 6 MiB です。
