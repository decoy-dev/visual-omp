import { ArrowUp, At, BookBookmark, Clock, Command, GraduationCap, Microphone, PaperPlaneRight, Paperclip, Plus, Square } from "@phosphor-icons/react";
import type { ComposerModelItem } from "@shared/contracts/composer";
import { AnimatePresence, motion } from "motion/react";
import { memo, type RefObject, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { chatSlots } from "../../registry/slots";
import type { SessionController } from "../../state/session";
import { duration, Kbd, Menu, MenuCheckboxItem, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Popover, PopoverContent, PopoverTrigger, spring, Tooltip } from "../../ui";
import { ModelTagMenu } from "./ComposerTags";
import { type ComposerMode, composerText, useComposerDrafts } from "./drafts";
import type { FuzzyMatch } from "./fuzzy";
import { MentionPicker } from "./MentionPicker";
import type { LibraryTab } from "./PromptLibrary";
import { SlashMenu, type slashOptions } from "./SlashMenu";
// Imported synchronously so Radix PopoverContent mounts schedule controls on the opening frame.
import { SchedulePopoverContent } from "./SchedulePopover";
import { QUICK_MODES } from "./tools";
import { useVoiceRequests, VoiceTool } from "./VoiceTool";

export const IS_MAC = window.vomp.platform === "darwin";

/**
 * Motion for the action buttons as they appear and leave. Their layout animates only when the set of
 * buttons changes (`layoutDependency` = `actionSet`): a resize of the composer, such as the side panel
 * opening, must move them instantly instead of sliding them across the window.
 */
const actionMotion = {
	layout: "position",
	initial: { opacity: 0, scale: 0.9 },
	animate: { opacity: 1, scale: 1 },
	exit: { opacity: 0, scale: 0.9, transition: { duration: duration.fast, ease: "easeIn" } },
	transition: spring.snappy,
	className: "inline-flex",
} as const;

export const ComposerToolbar = memo(function ComposerToolbar({
	session,
	tabId,
	readOnly,
	mode,
	voiceOn,
	working,
	questionPending,
	awaitingAsyncWork,
	queueing,
	canSend,
	visualCanSend,
	actionSet,
	tspReason,
	textarea,
	onPickFiles,
	onStartMention,
	onOpenLibrary,
	onVoiceActiveChange,
	onSubmit,
}: {
	session: SessionController;
	tabId: string;
	readOnly: boolean;
	mode: ComposerMode | null;
	voiceOn: boolean;
	working: boolean;
	questionPending: boolean;
	awaitingAsyncWork: boolean;
	queueing: boolean;
	canSend: boolean;
	visualCanSend: boolean;
	actionSet: string;
	tspReason: string | null;
	textarea: RefObject<HTMLTextAreaElement | null>;
	onPickFiles(): void;
	onStartMention(): void;
	onOpenLibrary(tab: LibraryTab): void;
	onVoiceActiveChange?: (active: boolean) => void;
	onSubmit(now: boolean): void;
}) {
	const { t } = useTranslation("composer");
	const mod = IS_MAC ? "⌘" : "Ctrl+";
	const sendNowKeys = `${mod}↵`;
	/**
	 * Plus menu items that move focus themselves (to the text box or a dialog) mark the close, so the menu
	 * skips returning focus to the plus button for them; dismissing the menu (Esc, outside click) still returns it there.
	 */
	const menuRedirect = useRef(false);
	const [scheduleOpen, setScheduleOpen] = useState(false);
	const fromMenu = (action: () => void) => () => {
		menuRedirect.current = true;
		action();
	};
	const tools = chatSlots.use().filter(slot => slot.placement === "composerTools");
	const leadTools = tools.filter(slot => slot.order < 50);
	const trailTools = tools.filter(slot => slot.order >= 50);

	return (
		<div className="flex min-w-0 flex-nowrap items-center justify-between gap-1 pt-0.5">
			<div
				className="flex min-w-0 flex-1 flex-nowrap items-center gap-0.5 overflow-x-auto py-0.5 scroll-px-1 [scrollbar-width:none]"
				onFocusCapture={event => {
					if (event.currentTarget.contains(event.target)) event.target.scrollIntoView({ block: "nearest", inline: "nearest" });
				}}
			>
				<Menu>
					<Tooltip content={t("plus.tip")}>
						<MenuTrigger asChild disabled={readOnly}>
							<button
								type="button"
								aria-label={t("plus.label")}
								className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-fg-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45 data-[state=open]:bg-selected"
							>
								<Plus className="size-4" aria-hidden />
							</button>
						</MenuTrigger>
					</Tooltip>
					<MenuContent
						side="top"
						align="start"
						onCloseAutoFocus={event => {
							if (!menuRedirect.current) return;
							menuRedirect.current = false;
							event.preventDefault();
						}}
					>
						<MenuItem icon={<Paperclip />} onSelect={fromMenu(onPickFiles)}>
							{t("plus.attach")}
						</MenuItem>
						<MenuItem icon={<At />} onSelect={fromMenu(() => requestAnimationFrame(onStartMention))}>
							{t("plus.mention")}
						</MenuItem>
						<MenuSeparator />
						<MenuItem icon={<BookBookmark />} onSelect={fromMenu(() => onOpenLibrary("saved"))}>
							{t("plus.library")}
						</MenuItem>
						<MenuItem icon={<GraduationCap />} onSelect={fromMenu(() => onOpenLibrary("skills"))}>
							{t("plus.skills")}
						</MenuItem>
						<MenuItem icon={<Command />} onSelect={fromMenu(() => onOpenLibrary("commands"))}>
							{t("plus.commands")}
						</MenuItem>
						<MenuSeparator />
						{QUICK_MODES.map(({ mode: quick, glyph }) => (
							<MenuCheckboxItem
								key={quick}
								checked={mode === quick}
								shortcut={glyph}
								onSelect={fromMenu(() => {
									useComposerDrafts.getState().setMode(tabId, mode === quick ? null : quick);
									requestAnimationFrame(() => textarea.current?.focus());
								})}
							>
								{t(`modes.${quick}.label`)}
							</MenuCheckboxItem>
						))}
						<MenuItem
							icon={<Microphone />}
							onSelect={fromMenu(() => {
								useVoiceRequests.getState().requestStart(tabId);
								// With voice off the request opens the voice dialog, which takes focus itself.
								if (voiceOn) requestAnimationFrame(() => textarea.current?.focus());
							})}
						>
							{t("voice.start")}
						</MenuItem>
					</MenuContent>
				</Menu>
				{leadTools.map(slot => (
					<slot.component key={slot.id} session={session} />
				))}
			</div>
			<div className="flex shrink-0 flex-nowrap items-center gap-0.5">
				{trailTools.map(slot => (
					<slot.component key={slot.id} session={session} />
				))}
				<div data-composer-actions className="flex shrink-0 flex-nowrap items-center gap-1">
					<VoiceTool session={session} onActiveChange={onVoiceActiveChange} />
					<Popover
						open={scheduleOpen && !readOnly}
						onOpenChange={(next) => {
							if (readOnly) return;
							setScheduleOpen(next);
						}}
					>
						<Tooltip content={t("schedule.triggerTip")}>
							<PopoverTrigger asChild>
								<button
									type="button"
									disabled={readOnly}
									aria-label={t("schedule.trigger")}
									className="inline-flex size-7 items-center justify-center rounded-md text-fg-muted outline-none transition-colors duration-(--dur-fast) enabled:hover:bg-hover enabled:hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45"
								>
									<Clock className="size-4" aria-hidden />
								</button>
							</PopoverTrigger>
						</Tooltip>
						<PopoverContent width={320} side="top" align="end" title={t("schedule.title")} description={t("schedule.description")}>
							{scheduleOpen && (
								<SchedulePopoverContent
									session={session}
									initialDraft={composerText(useComposerDrafts.getState(), tabId)}
									onDone={() => setScheduleOpen(false)}
								/>
							)}
						</PopoverContent>
					</Popover>
					<AnimatePresence initial={false} mode="popLayout">
						{(working || questionPending) && (
							<motion.span key="stop" layoutDependency={actionSet} {...actionMotion}>
								<Tooltip content={t(!questionPending && awaitingAsyncWork ? "send.stopWaiting" : "send.stop")} shortcut="Esc">
									<button
										type="button"
										aria-label={t(!questionPending && awaitingAsyncWork ? "send.stopWaiting" : "send.stop")}
										onClick={() => session.abort()}
										className="relative inline-flex size-7 items-center justify-center rounded-md bg-err-bg text-err outline-none transition-[background-color,color,scale] duration-(--dur-fast) hover:bg-err hover:text-fg-inverse active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
									>
										<svg className="pointer-events-none absolute inset-0 size-7" viewBox="0 0 28 28" aria-hidden="true">
											<rect x="1.5" y="1.5" width="25" height="25" rx="6.5" fill="none" stroke="currentColor" strokeOpacity="0.24" strokeWidth="1.5" />
											<rect x="1.5" y="1.5" width="25" height="25" rx="6.5" fill="none" stroke="currentColor" strokeWidth="1.8" className="vo-stop-stroke" />
										</svg>
										<Square weight="fill" className="relative z-1 size-3" aria-hidden />
									</button>
								</Tooltip>
							</motion.span>
						)}
						{queueing && canSend && (
							<motion.span key="now" layoutDependency={actionSet} {...actionMotion}>
								<Tooltip content={t("send.nowTip")} shortcut={sendNowKeys}>
									<button
										type="button"
										aria-label={t("send.now")}
										aria-keyshortcuts={IS_MAC ? "Meta+Enter" : "Control+Enter"}
										onClick={() => onSubmit(true)}
										className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-fg-muted outline-none transition-colors duration-(--dur-fast) hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
									>
										<PaperPlaneRight className="size-3.5 shrink-0" aria-hidden />
										<span className="whitespace-nowrap @max-[28rem]/composer:hidden">{t("send.now")}</span>
										<Kbd className="@max-[28rem]/composer:hidden">{sendNowKeys}</Kbd>
									</button>
								</Tooltip>
							</motion.span>
						)}
						{queueing && canSend && (
							<motion.span key="queue" layoutDependency={actionSet} {...actionMotion}>
								<Tooltip content={t("send.queueTip")} shortcut="↵">
									<button
										type="button"
										onClick={() => onSubmit(false)}
										className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md bg-accent px-2.5 text-xs font-semibold text-accent-fg shadow-(--shadow-primary) outline-none transition-[background-color,scale] duration-(--dur-fast) hover:bg-accent-hover active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
									>
										<ArrowUp className="size-3.5 shrink-0" aria-hidden />
										{t("send.queue")}
									</button>
								</Tooltip>
							</motion.span>
						)}
						{!queueing && (
							<motion.span key="send" layoutDependency={actionSet} {...actionMotion}>
								<Tooltip content={tspReason ?? t("send.tip")} shortcut="↵">
									<button
										type="button"
										aria-label={t("send.label")}
										disabled={!visualCanSend}
										aria-disabled={!canSend || undefined}
										onClick={() => onSubmit(false)}
										className="inline-flex size-7 items-center justify-center rounded-md bg-accent text-accent-fg shadow-(--shadow-primary) outline-none transition-[background-color,scale,opacity] duration-(--dur-fast) enabled:hover:bg-accent-hover enabled:active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45"
									>
										<ArrowUp className="size-4" aria-hidden />
									</button>
								</Tooltip>
							</motion.span>
						)}
					</AnimatePresence>
				</div>
			</div>
		</div>
	);
});

export const ComposerSettingsFooter = memo(function ComposerSettingsFooter({
	tspReason,
	formQuestionBlocked,
	btwReasonBlocked,
	btwDraft,
}: {
	tspReason: string | null;
	formQuestionBlocked: boolean;
	btwReasonBlocked: boolean;
	btwDraft: boolean;
}) {
	const { t } = useTranslation("composer");
	const showReason = Boolean(tspReason && !formQuestionBlocked && !btwReasonBlocked);
	const showBtw = Boolean(btwDraft && !tspReason);
	if (!showReason && !showBtw) return null;

	return (
		<>
			{showReason && (
				<div role="status" className="px-1 pt-2 text-sm text-fg-muted">
					{tspReason}
				</div>
			)}
			{showBtw && (
				<div role="status" className="px-1 pt-2 text-sm text-fg-muted">
					{t("btwShortcut")}
				</div>
			)}
		</>
	);
});

export const ComposerModeBadge = memo(function ComposerModeBadge({
	mode,
	tabId,
	textarea,
}: {
	mode: ComposerMode | null;
	tabId: string;
	textarea: RefObject<HTMLTextAreaElement | null>;
}) {
	const { t } = useTranslation("composer");
	return (
		<AnimatePresence initial={false}>
			{mode && (
				<motion.span
					key="mode"
					initial={{ opacity: 0, scale: 0.8 }}
					animate={{ opacity: 1, scale: 1 }}
					exit={{ opacity: 0, scale: 0.8, transition: { duration: duration.fast, ease: "easeIn" } }}
					transition={spring.snappy}
					className="inline-flex shrink-0"
				>
					<Tooltip content={t(`modes.${mode}.tip`)}>
						<button
							type="button"
							onClick={() => {
								useComposerDrafts.getState().setMode(tabId, null);
								textarea.current?.focus();
							}}
							aria-label={t("modes.exit", { mode: t(`modes.${mode}.label`) })}
							className="mt-0.5 inline-flex h-(--text-base--line-height) shrink-0 items-center rounded-sm bg-selected px-1.5 font-mono text-sm font-semibold text-fg outline-none focus-visible:outline-2 focus-visible:outline-ring"
						>
							{mode === "shell" ? "!" : "$"}
						</button>
					</Tooltip>
				</motion.span>
			)}
		</AnimatePresence>
	);
});

export function ComposerPopupMenu({
	tagOpen,
	tagId,
	tagItems,
	tagActive,
	onTagActive,
	onPickTag,
	mention,
	pickerId,
	matches,
	activeMatch,
	onActiveMatch,
	onPickMention,
	slashOpen,
	slashId,
	slashMenu,
	slashActive,
	onSlashActive,
	onPickSlash,
}: {
	tagOpen: boolean;
	tagId: string;
	tagItems: readonly ComposerModelItem[] | null;
	tagActive: number;
	onTagActive(index: number): void;
	onPickTag(item: ComposerModelItem): void;
	mention: boolean;
	pickerId: string;
	matches: readonly FuzzyMatch[] | null;
	activeMatch: number;
	onActiveMatch(index: number): void;
	onPickMention(path: string): void;
	slashOpen: boolean;
	slashId: string;
	slashMenu: ReturnType<typeof slashOptions> | null;
	slashActive: number;
	onSlashActive(index: number): void;
	onPickSlash(item: Parameters<typeof SlashMenu>[0]["onPick"] extends (i: infer I) => void ? I : never): void;
}) {
	if (tagOpen) {
		return <ModelTagMenu id={tagId} items={tagItems ? [...tagItems] : null} active={tagActive} onActive={onTagActive} onPick={onPickTag} />;
	}
	if (mention) {
		return (
			<MentionPicker
				id={pickerId}
				matches={matches ? [...matches] : null}
				active={matches && matches.length > 0 ? Math.min(activeMatch, matches.length - 1) : 0}
				onActive={onActiveMatch}
				onPick={onPickMention}
			/>
		);
	}
	if (slashOpen) {
		return <SlashMenu id={slashId} options={slashMenu} active={slashActive} onActive={onSlashActive} onPick={onPickSlash} />;
	}
	return null;
}
