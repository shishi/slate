import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { browserApi } from "./api/client";
import { App } from "./app";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("root_element_missing");

createRoot(root).render(
  <StrictMode>
    <App api={browserApi} />
  </StrictMode>,
);
