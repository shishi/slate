# Slate

[English](README.md) | 日本語

Slate は、自分のサーバーにある Markdown や HTML のファイルをブラウザーで編集する、一人用のアプリです。PWA としてインストールすれば、オフラインでも使えます。

![ファイル一覧、Markdown の編集画面とプレビュー、目次を並べた Slate の画面](docs/images/user-guide/workspace.png)

> [!IMPORTANT]
> Slate に認証機能はありません。接続できる人は誰でも、保存したファイルを読み書きできます。
> 自宅サーバーや Tailscale などを理解し、接続できる端末を自分で制限できる人に向けたアプリです。

画面は日本語と英語で表示できます。ブラウザーの言語に合わせて切り替わり、[設定でも選べます](docs/user-guide.ja.md#表示言語)。

## 特徴

- **一人用**: 一人の利用者が、一つのフォルダー（Vault）を複数の端末から使います。利用者ごとのアカウントや権限はありません。
- **ローカルファイルを直接編集**: ノートは、Slate を動かすサーバーのフォルダーに通常のファイルとして保存します。ほかのエディターでも同じファイルを編集できます。
- **認証なし**: ログイン画面はありません。接続できる端末は、[Tailscale などサーバー側の仕組みで制限](docs/server-operations.ja.md#公開範囲とホスト管理)します。
- **PWA としてどこでもオフラインで動作**: 対応ブラウザーから、パソコンやスマートフォンにインストールできます。一度同期すれば、接続のない場所でも起動し、取得済みのノートの編集や新規作成ができます。変更は再接続後に同期します。localhost 以外で開く場合、インストールとオフライン動作には HTTPS が必要です。
- **変更履歴から復元**: 保存のたびに前の内容を残すので、見比べて元に戻せます。ほかのエディターでの変更も、Slate が検出した時点で記録します。
- **MCP で AI からノートを操作**: [ChatGPT](docs/chatgpt-private-mcp.ja.md) や[ほかの MCP クライアント](docs/mcp-reference.ja.md)からノートを検索・作成・編集できます。Slate をインターネットに公開する必要はありません。AI が読んだ内容は、その AI サービスに渡ります。

## 使い始める

1. Linux では、Docker か Podman で[公開済みのコンテナーイメージを起動する](docs/server-operations.ja.md#oci-コンテナー)か、[`nix run` で Slate を起動します](docs/server-operations.ja.md#linux-で-nix-run-から起動する)。Apple シリコン搭載の Mac では [Nix の devShell でビルドして起動します](docs/server-operations.ja.md#ビルド済みサーバーの起動)。
2. ほかの端末から使う場合は、[接続できる端末を限定して公開](docs/server-operations.ja.md#公開範囲とホスト管理)します。
3. [操作ガイド](docs/user-guide.ja.md)を見ながらノートを書きます。

## 文書

| 知りたいこと               | 文書                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| 対応する機能と対象外       | [機能契約と対応範囲](docs/implementation-status.ja.md)                                             |
| 保存・同期・競合時の動作   | [機能仕様](docs/feature-reference.ja.md)                                                           |
| 設定・更新・バックアップ   | [運用ガイド](docs/server-operations.ja.md)                                                         |
| ChatGPT などからの読み書き | [ChatGPT 接続ガイド](docs/chatgpt-private-mcp.ja.md)、[MCP リファレンス](docs/mcp-reference.ja.md) |
| 開発環境・ビルド・テスト   | [開発ガイド](docs/development.ja.md)                                                               |
| 設計を選んだ理由           | [設計判断の記録（ADR、英語）](docs/ADR/)                                                           |

## ライセンス

Slate は [MIT ライセンス](LICENSE)で配布します。[同梱フォント](apps/web/public/font-licenses/README.ja.md)は SIL Open Font License 1.1 です。
