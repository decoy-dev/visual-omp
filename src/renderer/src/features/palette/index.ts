/**
 * Command palette (⌘K), omp screen sheet (⌘J) with its auto-open watcher, and app-wide
 * shortcut/menu routing.
 */
import { createElement, useEffect, useState } from "react";
import { DialogLoadFailed, lazyView } from "../../registry/lazy";
import { globals } from "../../registry/slots";
import { useApp } from "../../state/app";
import "./commands";
import { OverlayWatcher } from "./OverlayWatcher";
import { Shortcuts } from "./Shortcuts";
import { TerminalSheetHost } from "./TerminalSheet";

const LazyPaletteHost = lazyView(
	() => import("./Palette").then(module => module.PaletteHost),
	null,
	({ retry }) => createElement(DialogLoadFailed, { retry, close: () => useApp.getState().setPaletteOpen(false) }),
);

function PaletteHostGate() {
	const open = useApp(state => state.paletteOpen);
	const [mounted, setMounted] = useState(false);
	useEffect(() => {
		if (open) setMounted(true);
	}, [open]);
	useEffect(() => {
		const timer = window.setTimeout(() => {
			void LazyPaletteHost.preload().catch(() => {});
		}, 0);
		return () => window.clearTimeout(timer);
	}, []);
	if (!open && !mounted) return null;
	return createElement(LazyPaletteHost);
}

globals.register({ id: "palette", component: PaletteHostGate });
globals.register({ id: "terminal-sheet", component: TerminalSheetHost });
globals.register({ id: "terminal-sheet-watcher", component: OverlayWatcher });
globals.register({ id: "shortcuts", component: Shortcuts });
