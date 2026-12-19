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
  const code = error instanceof Error ? error.message : "backup_failed";
  console.error(messages[code]?.[language] ?? code);
  process.exitCode = 1;
}
