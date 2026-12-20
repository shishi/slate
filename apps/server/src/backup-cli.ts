import { parseArgs } from "node:util";
import { pickEnvironmentLanguage } from "../../../shared/language";
import { createBackup, restoreBackup } from "./backup";
import { loadConfig } from "./config";

const syntax =
  "backup --output PATH | restore --input PATH --vault-root PATH --state-root PATH [--dry-run]";
const unsupported = {
  ja: "使えない引数です",
  en: "This argument is not supported",
};
const language = pickEnvironmentLanguage(process.env);
const messages: Record<string, { ja: string; en: string }> = {
  usage: { ja: `使い方: ${syntax}`, en: `usage: ${syntax}` },
  ERR_PARSE_ARGS_UNKNOWN_OPTION: unsupported,
  ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL: unsupported,
  ERR_PARSE_ARGS_INVALID_OPTION_VALUE: {
    ja: "値の指定が正しくありません",
    en: "The value of this option is missing or not valid",
  },
  "SLATE_VAULT_ROOT must be an absolute path": {
    ja: "SLATE_VAULT_ROOT には Vault の絶対パスを指定してください。",
    en: "SLATE_VAULT_ROOT must be an absolute path",
  },
  "SLATE_STATE_ROOT must be an absolute path": {
    ja: "SLATE_STATE_ROOT には状態ディレクトリーの絶対パスを指定してください。",
    en: "SLATE_STATE_ROOT must be an absolute path",
  },
  "PORT must be a valid port": {
    ja: "PORT には 1 から 65535 までの整数を指定してください。",
    en: "PORT must be a valid port",
  },
  "SLATE_ALLOWED_ORIGIN must be a valid URL": {
    ja: "SLATE_ALLOWED_ORIGIN には有効な URL を指定してください。",
    en: "SLATE_ALLOWED_ORIGIN must be a valid URL",
  },
  "SLATE_RUN_ORIGIN must be a separate HTTP origin": {
    ja: "SLATE_RUN_ORIGIN には Main と異なる HTTP または HTTPS のオリジンを指定してください。",
    en: "SLATE_RUN_ORIGIN must be a separate HTTP origin",
  },
  state_root_inside_vault: {
    ja: "Vault と状態ディレクトリーは、互いに含まない場所を指定してください。\nstate_root_inside_vault",
    en: "The vault and the state directory may not contain each other.\nstate_root_inside_vault",
  },
  invalid_vault_path: {
    ja: "パスが正しくありません。Vault 内の相対パスを確認してください。\ninvalid_vault_path",
    en: "The path is invalid. Check the relative path within the vault.\ninvalid_vault_path",
  },
  symlink_unsupported: {
    ja: "シンボリックリンクを含むパスは指定できません。実体のパスを指定してください。\nsymlink_unsupported",
    en: "Use a path that does not traverse a symbolic link.\nsymlink_unsupported",
  },
  vault_path_not_found: {
    ja: "パスが見つかりません。フォルダーの場所を確認してください。\nvault_path_not_found",
    en: "The path was not found. Check the folder location.\nvault_path_not_found",
  },
  backup_root_overlap: {
    ja: "Vault、状態ディレクトリー、バックアップは、互いに含まない場所を指定してください。",
    en: "Specify separate locations for the vault, the state directory and the backup. None may contain another.",
  },
  backup_invalid_root: {
    ja: "Vault と状態ディレクトリーにはフォルダーを指定してください。",
    en: "The vault and the state directory must be folders.",
  },
  backup_unsupported_entry: {
    ja: "ファイル・フォルダー・リンク以外の項目があるため、バックアップを作成できません。",
    en: "The backup cannot be created, because an item is not a file, a folder or a link.",
  },
  backup_invalid_file: {
    ja: "バックアップに必要なファイルが、通常のファイルではありません。",
    en: "A file that the backup needs is not a regular file.",
  },
  backup_invalid_database: {
    ja: "バックアップの履歴データベースが壊れています。処理を中止しました。",
    en: "The history database of the backup is damaged. The operation was stopped.",
  },
  restore_parent_not_found: {
    ja: "復元先の親フォルダーがありません。作成してから再実行してください。",
    en: "The parent folder of a restore destination does not exist. Create it and run the restore again.",
  },
  restore_invalid_marker: {
    ja: "未完了の復元の記録が正しくありません。処理を中止しました。",
    en: "The record of an unfinished restore is not valid. The operation was stopped.",
  },
  runtime_in_use: {
    ja: "別の Slate、バックアップ、復元処理がこの状態ディレクトリーを使用しています。",
    en: "Another Slate, backup or restore process is using this state directory.",
  },
  backup_pending_operations: {
    ja: "保留中の操作があるためバックアップを作成できません。Slate の起動時復旧後に作成できます。",
    en: "Pending operations prevent a backup. Create it after Slate finishes its startup recovery.",
  },
  backup_source_changed: {
    ja: "コピー中に外部更新を検出したため、バックアップを確定しませんでした。",
    en: "An outside change was detected during copying, so the backup was not finalized.",
  },
  backup_checksum_mismatch: {
    ja: "バックアップのチェックサムが一致しません。処理を中止しました。",
    en: "The backup checksum does not match. The operation was stopped.",
  },
  backup_destination_exists: {
    ja: "バックアップ先は未作成のディレクトリーを指定してください。",
    en: "Specify a backup destination that does not exist yet.",
  },
  restore_destination_exists: {
    ja: "既存の復元先は上書きしません。未作成の Vault と状態ディレクトリーを指定してください。",
    en: "An existing restore destination is never overwritten. Specify a vault directory and a state directory that do not exist yet.",
  },
  restore_destination_changed: {
    ja: "復元先の変更を検出したため、上書きせず中止しました。",
    en: "A change to the restore destination was detected, so the restore was stopped without overwriting it.",
  },
  restore_incomplete: {
    ja: "未完了の復元があります。同じバックアップと復元先の復元処理を再実行できます。",
    en: "A restore is unfinished. Run the restore again with the same backup and destination.",
  },
};

const permissionDenied = "アクセスが拒否されました。権限を確認してください。";
const filesystemMessages: Record<string, string> = {
  EACCES: permissionDenied,
  EPERM: permissionDenied,
  EEXIST: "同じパスに項目が存在します。パスを確認してください。",
  EISDIR:
    "通常のファイルが必要な場所にフォルダーがあります。パスを確認してください。",
  ELOOP: "シンボリックリンクをたどれません。実体のパスを確認してください。",
  ENOENT: "ファイルまたはフォルダーが見つかりません。パスを確認してください。",
  ENOSPC: "書き込みに必要な空き容量がありません。空き容量を確保してください。",
  ENOTDIR:
    "フォルダーが必要な場所にファイルがあります。パスを確認してください。",
  EROFS:
    "読み取り専用の場所には書き込めません。書き込み可能な場所を指定してください。",
};

function formatError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const message = messages[error.message];
  if (message) return message[language];
  if (language !== "ja") return error.message;

  const { code, syscall, path, dest } = error as NodeJS.ErrnoException & {
    dest?: string;
  };
  if (code === "SQLITE_CANTOPEN") {
    return "データベースを開けません。状態ディレクトリーの場所と権限を確認してください。\nSQLITE_CANTOPEN";
  }
  if (code && filesystemMessages[code]) {
    if (!syscall || !path)
      return `${filesystemMessages[code]}\n${error.message}`;
    const destination = dest === undefined ? "" : ` -> '${dest}'`;
    return `${filesystemMessages[code]}\n${code}: ${syscall} '${path}'${destination}`;
  }
  return error.message;
}

function parseOptions() {
  try {
    return parseArgs({
      args: process.argv.slice(3),
      options: {
        output: { type: "string" },
        input: { type: "string" },
        "vault-root": { type: "string" },
        "state-root": { type: "string" },
        "dry-run": { type: "boolean", default: false },
      },
    }).values;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    const reason = messages[code ?? ""];
    if (!reason) throw error;
    // A rejected argument can itself contain quotes, so take all of it.
    const argument =
      code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE"
        ? /--[\w-]+/.exec(message)?.[0]
        : message.slice(message.indexOf("'") + 1, message.lastIndexOf("'"));
    console.error(`${reason[language]}: ${argument}`);
    throw new Error("usage");
  }
}

try {
  const values = parseOptions();
  const command = process.argv[2];
  if (command === "backup" && values.output) {
    await createBackup(loadConfig(), values.output);
    console.log(JSON.stringify({ status: "completed", output: values.output }));
  } else if (
    command === "restore" &&
    values.input &&
    values["vault-root"] &&
    values["state-root"]
  ) {
    const result = await restoreBackup(
      values.input,
      values["vault-root"],
      values["state-root"],
      values["dry-run"],
    );
    console.log(
      JSON.stringify({
        status: values["dry-run"] ? "validated" : "completed",
        ...result,
      }),
    );
  } else throw new Error("usage");
} catch (error) {
  console.error(formatError(error));
  process.exitCode = 1;
}
