import "./theme/tokens.css";
import "./theme/base.css";
import "./i18n";
import "./features";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { installRendererErrorTelemetry } from "./state/telemetry";

installRendererErrorTelemetry();

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
createRoot(root).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
