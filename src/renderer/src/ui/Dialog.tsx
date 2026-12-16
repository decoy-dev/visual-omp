import * as RD from "@radix-ui/react-dialog";
import { Warning, X } from "@phosphor-icons/react";
import type { ComponentPropsWithRef, ReactNode, RefObject } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "./cn";
import { closeButton } from "./styles";

export const Dialog = RD.Root;
export const DialogTrigger = RD.Trigger;
export const DialogClose = RD.Close;

export type DialogSize = "sm" | "md" | "lg" | "xl" | "full";

const dialogSizes: Record<DialogSize, string> = {
	sm: "w-100 max-h-[calc(100vh-64px)] max-w-[calc(100vw-32px)]",
	md: "w-120 max-h-[calc(100vh-64px)] max-w-[calc(100vw-32px)]",
	lg: "w-140 max-h-[calc(100vh-64px)] max-w-[calc(100vw-32px)]",
	xl: "w-180 max-h-[calc(100vh-64px)] max-w-[calc(100vw-32px)]",
	/** Nearly the whole window, for previews of wide content. */
	full: "h-[calc(100vh-32px)] w-[calc(100vw-32px)]",
};

export interface DialogContentProps extends Omit<ComponentPropsWithRef<typeof RD.Content>, "title"> {
	title: ReactNode;
	description?: ReactNode;
	/** Right-aligned action row, e.g. [Cancel][Action]. */
	footer?: ReactNode;
	/** Icon buttons in the header, before the close button. */
	actions?: ReactNode;
	size?: DialogSize;
	/** Destructive confirmations: warning glyph, and clicking the scrim does not dismiss. */
	destructive?: boolean;
	/** Hides the corner close button (Esc still cancels). */
	hideClose?: boolean;
	/** Optional first focus target; dialogs without one keep Radix's default focus order. */
	initialFocus?: RefObject<HTMLElement | null>;
}

/**
 * Centered modal. Focus is trapped while open and returned to the trigger on close (Radix).
 * Enters with a spring scale + fade and leaves with a short scale-down (`.vo-dialog` in ui.css); crossfade only under
 * reduced motion.
 */
export function DialogContent({
	title,
	description,
	footer,
	actions,
	size = "md",
	destructive = false,
	hideClose = false,
	initialFocus,
	className,
	children,
	onPointerDownOutside,
	onOpenAutoFocus,
	...rest
}: DialogContentProps) {
	const { t } = useTranslation("shell");
	return (
		<RD.Portal>
			<RD.Overlay className="vo-scrim fixed inset-0 z-(--z-dialog-scrim) bg-backdrop vo-frost-modal" />
			<RD.Content
				{...(description ? null : { "aria-describedby": undefined })}
				onOpenAutoFocus={event => {
					onOpenAutoFocus?.(event);
					if (!event.defaultPrevented && initialFocus?.current) {
						event.preventDefault();
						initialFocus.current.focus();
					}
				}}
				onPointerDownOutside={(event) => {
					if (destructive) event.preventDefault();
					onPointerDownOutside?.(event);
				}}
				className={cn(
					"vo-dialog fixed left-1/2 top-1/2 z-(--z-dialog) flex -translate-x-1/2 -translate-y-1/2 flex-col",
					"rounded-lg border border-border bg-overlay text-fg shadow-(--shadow-overlay) outline-none",
					dialogSizes[size],
					className,
				)}
				{...rest}
			>
				<div className="flex items-start gap-3 px-card pt-card">
					{destructive && (
						<span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-md bg-err-bg text-err">
							<Warning className="size-4" aria-hidden />
						</span>
					)}
					<div className="min-w-0 flex-1">
						<RD.Title className="text-lg font-semibold text-fg">{title}</RD.Title>
						{description && <RD.Description className="mt-1 text-md text-fg-muted">{description}</RD.Description>}
					</div>
					{actions && <div className="-mt-1 flex shrink-0 items-center gap-1">{actions}</div>}
					{!hideClose && (
						<RD.Close data-dialog-close aria-label={t("ui.close", { defaultValue: "Close" })} className={cn("-mr-1.5 -mt-1", closeButton)}>
							<X className="size-4" aria-hidden />
						</RD.Close>
					)}
				</div>
				{children && <div className="min-h-0 flex-1 overflow-y-auto px-card pt-card text-md">{children}</div>}
				{footer ? (
					<div className="flex flex-wrap items-center justify-end gap-2 px-card pb-card pt-card">{footer}</div>
				) : (
					<div className="pb-card" />
				)}
			</RD.Content>
		</RD.Portal>
	);
}
