# Sources and licenses of bundled fonts

English | [日本語](README.ja.md)

The six bundled fonts are distributed under the SIL Open Font License 1.1. The link in each row leads to the copyright notice and the original license text.

| Font           | Bundled version and weights               | Source                                                                       | License text                      |
| -------------- | ----------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------- |
| Noto Sans JP   | Variable, 100–900                         | Google Fonts                                                                 | [OFL](notosansjp-OFL.txt)         |
| Noto Serif JP  | Variable, 200–900                         | Google Fonts                                                                 | [OFL](notoserifjp-OFL.txt)        |
| BIZ UDPGothic  | Regular and Bold                          | Google Fonts                                                                 | [OFL](bizudpgothic-OFL.txt)       |
| BIZ UDPMincho  | Regular and Bold                          | Google Fonts                                                                 | [OFL](bizudpmincho-OFL.txt)       |
| NOTONOTO       | v0.0.3 standard edition, Regular and Bold | [Official release](https://github.com/yuru7/NOTONOTO/releases/tag/v0.0.3)    | [License](NOTONOTO-LICENSE.txt)   |
| UDEV Gothic NF | v2.2.0 NF edition, Regular and Bold       | [Official release](https://github.com/yuru7/udev-gothic/releases/tag/v2.2.0) | [License](UDEVGothic-LICENSE.txt) |

The Google Fonts files are `notosansjp`, `notoserifjp`, `bizudpgothic`, and `bizudpmincho` from commit [`bd8f81ddb5c74d5c8897b36ad88b440266245103`](https://github.com/google/fonts/tree/bd8f81ddb5c74d5c8897b36ad88b440266245103/ofl).
The monospaced fonts are the editions in `NOTONOTO_v0.0.3.zip` and `UDEVGothic_NF_v2.2.0.zip` whose half-width and full-width characters have a 1:2 width ratio.

## Distribution format

The original TTF files were compressed with `woff2_compress` from Google WOFF2 1.0.2. The included characters, glyphs, font names, and metadata are unchanged.
The repository contains the WOFF2 files. `apps/web/src/fonts.css` maps the fonts and weights.
