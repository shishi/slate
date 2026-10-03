import { ja } from "../../ui/ja";
import type { AutosaveStatus } from "./use-logical-autosave";

const labels: Record<AutosaveStatus, string> = {
  disabled: ja.workspace.readOnly,
  pending: ja.workspace.savePending,
  saving: ja.workspace.saving,
  synced: ja.workspace.synced,
  conflict: ja.workspace.conflict,
  error: ja.workspace.saveError,
};

export function SaveState({ status }: { status: AutosaveStatus }) {
  return (
    <output className={`save-state save-state-${status}`} aria-live="polite">
      {labels[status]}
    </output>
  );
}
