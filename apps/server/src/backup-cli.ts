import { parseArgs } from "node:util";
import { pickEnvironmentLanguage } from "../../../shared/language";
import { createBackup, restoreBackup } from "./backup";
import { loadConfig } from "./config";

const messages: Record<string, { ja: string; en: string }> = {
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

try {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      output: { type: "string" },
      input: { type: "string" },
      "vault-root": { type: "string" },
      "state-root": { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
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
  } else
    throw new Error(
      "usage: backup --output PATH | restore --input PATH --vault-root PATH --state-root PATH [--dry-run]",
    );
} catch (error) {
  const code = error instanceof Error ? error.message : "backup_failed";
  console.error(messages[code]?.[pickEnvironmentLanguage(process.env)] ?? code);
  process.exitCode = 1;
}
