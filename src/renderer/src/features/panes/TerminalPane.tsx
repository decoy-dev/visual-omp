/**
 * Terminal pane (DESIGN §3.7): xterm.js tabs of plain project shells, distinct from the omp
 * terminal sheet. `+` opens another shell; links open in the browser; colors follow `--term-*`.
 */
import { Plus, TerminalWindow } from "@phosphor-icons/react";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { lazyView } from "../../registry/lazy";
import type { PaneProps } from "../../registry/slots";
import { Button, EmptyState, IconButton, PresenceSwap, StatusDot, toast, useMotionReduced } from "../../ui";
import { TabStrip } from "./common";
import { newShell, type TerminalTab, useTerminals } from "./terminal";

/** xterm.js loads with the first terminal shown; until then the tab shows the terminal's empty surface. */
const XTermView = lazyView(
	() => import("./TerminalView").then(m => m.XTermView),
	() => <div className="flex min-h-0 flex-1 flex-col bg-(--term-bg)" />,
);

export const TerminalPane = memo(function TerminalPane({ session, projectPath }: PaneProps) {
	const { t } = useTranslation("panes");
	const reduced = useMotionReduced();
	const allTabs = useTerminals(state => state.tabs);
	const tabs = useMemo(
		() => (projectPath ? allTabs.filter(tab => tab.cwd === projectPath) : []),
		[allTabs, projectPath],
	);
	const active = useTerminals(state => (projectPath ? state.activeByProject[projectPath] ?? null : null));
	const activeTab = tabs.find(tab => tab.termId === active) ?? tabs[0] ?? null;

	const open = () => {
		if (!projectPath) return;
		newShell(projectPath, session?.tabId).catch((error: unknown) =>
			toast({ tone: "err", message: t("terminal.startFailed"), description: error instanceof Error ? error.message : String(error) }),
		);
	};

	const empty = (
		<EmptyState
			icon={<TerminalWindow />}
			title={t("terminal.emptyTitle")}
			body={t("terminal.empty")}
			actions={
				<Button size="sm" variant="primary" icon={<Plus />} disabled={!projectPath} onClick={open}>
					{t("terminal.newShell")}
				</Button>
			}
		/>
	);

	const label = (tab: TerminalTab) => tab.command ?? t("terminal.shellLabel", { n: tab.seq });
	const body =
		tabs.length === 0 ? (
			empty
		) : (
			<div className="flex min-h-0 flex-1 flex-col">
				<TabStrip
					label={t("terminal.tabs")}
					tabs={tabs.map(tab => ({
						id: tab.termId,
						label: label(tab),
						title: `${tab.command ?? t("terminal.shell")} · ${tab.cwd}`,
						icon:
							tab.exitCode === null ? (
								tab.command ? <StatusDot status="live" label={t("terminal.running")} /> : <TerminalWindow aria-hidden />
							) : (
								<StatusDot glyph status={tab.exitCode === 0 ? "ok" : "err"} label={t("terminal.finished")} />
							),
					}))}
					active={activeTab?.termId ?? null}
					onSelect={id => useTerminals.getState().activate(id)}
					onClose={id => useTerminals.getState().close(id)}
					closeLabel={tab => t("terminal.closeTab", { name: tab.label })}
					trailing={
						<IconButton
							className="m-0.5"
							size="sm"
							label={t("terminal.newShell")}
							icon={<Plus />}
							disabled={!projectPath}
							onClick={open}
						/>
					}
				/>
				{activeTab &&
					(reduced ? (
						<div key={activeTab.termId} className="flex min-h-0 flex-1 flex-col">
							<XTermView tab={activeTab} />
						</div>
					) : (
						<PresenceSwap swapKey={activeTab.termId} className="flex min-h-0 flex-1 flex-col">
							<XTermView tab={activeTab} />
						</PresenceSwap>
					))}
			</div>
		);

	if (reduced) {
		return (
			<div key={tabs.length === 0 ? "empty" : "tabs"} className="flex min-h-0 flex-1 flex-col">
				{body}
			</div>
		);
	}

	// The tab strip stays the presence owner while its last tab leaves: it fades out, then the empty state fades in.
	return (
		<PresenceSwap swapKey={tabs.length === 0 ? "empty" : "tabs"} className="flex min-h-0 flex-1 flex-col">
			{body}
		</PresenceSwap>
	);
});
