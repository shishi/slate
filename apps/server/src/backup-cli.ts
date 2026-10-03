import { parseArgs } from "node:util";
import { createBackup, restoreBackup } from "./backup";
import { loadConfig } from "./config";

const messages: Record<string, string> = {
  runtime_in_use:
    "別の Slate、バックアップ、復元処理がこの状態ディレクトリーを使用しています。",
  backup_pending_operations:
    "保留中の操作があるためバックアップを作成できません。Slate の起動時復旧後に作成できます。",
  backup_source_changed:
    "コピー中に外部更新を検出したため、バックアップを確定しませんでした。",
  backup_checksum_mismatch:
    "バックアップのチェックサムが一致しません。復元を中止しました。",
  backup_destination_exists:
    "バックアップ先は未作成のディレクトリーを指定してください。",
  restore_destination_exists:
    "既存の復元先は上書きしません。未作成の Vault と状態ディレクトリーを指定してください。",
  restore_destination_changed:
    "復元先の変更を検出したため、上書きせず中止しました。",
  restore_incomplete:
    "未完了の復元があります。同じバックアップと復元先の復元処理を再実行できます。",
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
  console.error(messages[code] ?? code);
  process.exitCode = 1;
}
