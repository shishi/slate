import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { browserApi } from "./api/client";
import { App } from "./app";
import { SyncProvider, useSyncServices } from "./sync/sync-provider";
import { language } from "./ui/language";
import "./styles.css";

document.documentElement.lang = language;

const root = document.getElementById("root");
if (!root) throw new Error("root_element_missing");

function SyncedApp() {
  const sync = useSyncServices();
  if (!sync) return null;
  return <App api={sync.api} sync={sync} />;
}

createRoot(root).render(
  <StrictMode>
    <SyncProvider api={browserApi}>
      <SyncedApp />
    </SyncProvider>
  </StrictMode>,
);
