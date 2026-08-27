import type { AutosaveStatus } from "./use-logical-autosave";

const labels: Record<AutosaveStatus, string> = {
  disabled: "読み取り専用",
  pending: "保存待ち",
  saving: "保存中",
  synced: "同期済み",
  conflict: "競合",
  error: "保存エラー",
};

export function SaveState({ status }: { status: AutosaveStatus }) {
  return (
    <output className={`save-state save-state-${status}`} aria-live="polite">
      {labels[status]}
    </output>
  );
}
