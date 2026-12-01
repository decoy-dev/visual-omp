import { sessionTitleText, splitCardTitle, stripPrivateUseGlyphs } from "@shared/titleCard";
import type { ReactNode } from "react";
import { Chip } from "./Chip";
import { cn } from "./cn";

export interface SessionTitleProps {
	title: string;
	className?: string;
	/** Wrap across multiple lines instead of truncating to one line (e.g. hover previews). */
	wrap?: boolean;
	/** Attach the browser's native title tooltip; disable when a custom hover card supplies the full title. */
	nativeTitle?: boolean;
}

/** A saved or live omp title: preserve its card code when its terminal font icon is unavailable. */
export function SessionTitle({ title, className, wrap = false, nativeTitle = true }: SessionTitleProps): ReactNode {
	// Parse before removing private-use icons, or a Nerd Font card would become an unrecognized plain title.
	const card = splitCardTitle(title);
	const text = sessionTitleText(title);
	const htmlTitle = nativeTitle ? text : undefined;
	if (!card) {
		return <span className={cn("block min-w-0", wrap ? "break-words" : "truncate", className)} title={htmlTitle}>{text}</span>;
	}
	const icon = stripPrivateUseGlyphs(card.icon);
	if (wrap) {
		return (
			<span className={cn("block min-w-0 max-w-full break-words", className)} title={htmlTitle}>
				{icon && <span aria-hidden className="mr-1.5 inline">{icon}</span>}
				<Chip className="relative -top-px mr-1.5 inline-flex h-4.5 align-middle px-1.5 font-mono leading-none">{card.code}</Chip>
				<span className="sr-only">: </span>
				<span>{stripPrivateUseGlyphs(card.title)}</span>
			</span>
		);
	}
	return (
		<span className={cn("flex min-w-0 max-w-full items-center gap-1.5", className)} title={htmlTitle}>
			{icon && <span aria-hidden className="shrink-0">{icon}</span>}
			<Chip className="h-5 px-1.5 font-mono">{card.code}</Chip>
			<span className="sr-only">: </span>
			<span className="min-w-0 truncate">{stripPrivateUseGlyphs(card.title)}</span>
		</span>
	);
}
