import { ImageSquare, X } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { type Ref, useState } from "react";
import { useTranslation } from "react-i18next";
import { duration, ease, Expand, IconButton, spring, useMotionReduced } from "../../ui";
import { useThumbnail } from "./attach";
import { type Attachment, useComposerDrafts } from "./drafts";

export const EMPTY_ATTACHMENTS: readonly Attachment[] = [];

/** An image waiting to go with the message. Sits directly under a popLayout AnimatePresence, which measures a leaving chip through this ref. */
export function AttachmentChip({ item, onRemove, layoutKey, ref }: { item: Attachment; onRemove(): void; layoutKey?: string; ref?: Ref<HTMLLIElement> }) {
	const { t } = useTranslation("composer");
	const reduced = useMotionReduced();
	const thumb = useThumbnail(item.path);
	return (
		<motion.li
			ref={ref}
			layout={reduced ? false : "position"}
			layoutDependency={layoutKey}
			initial={{ opacity: 0, scale: 0.92 }}
			animate={{ opacity: 1, scale: 1 }}
			exit={{ opacity: 0, scale: 0.92, transition: { duration: duration.fast, ease: "easeIn" } }}
			transition={{ layout: spring.gentle, scale: spring.snappy, opacity: { duration: duration.base, ease: ease.outQuart } }}
			className="group relative flex h-10 max-w-56 items-center gap-2 rounded-md border border-border bg-inset py-1 pr-1 pl-1"
		>
			{thumb ? (
				<img src={thumb} alt="" className="size-8 shrink-0 rounded-sm object-cover" />
			) : (
				<span className="inline-flex size-8 shrink-0 items-center justify-center rounded-sm bg-hover text-fg-faint">
					<ImageSquare className="size-4" aria-hidden />
				</span>
			)}
			<span className="min-w-0 truncate text-sm text-fg" title={item.path}>
				{item.name}
			</span>
			<IconButton size="sm" label={t("attach.remove", { name: item.name })} icon={<X />} onClick={onRemove} />
		</motion.li>
	);
}

/** Expandable chip tray; stays open while the last chips exit before collapsing. */
export function AttachmentTray({ tabId, attachments }: { tabId: string; attachments: readonly Attachment[] }) {
	const { t } = useTranslation("composer");
	const [chipsHeld, setChipsHeld] = useState(attachments.length > 0);
	if (attachments.length > 0 && !chipsHeld) setChipsHeld(true);

	let attachmentLayoutKey = "";
	for (const item of attachments) attachmentLayoutKey += `${item.path}\0`;

	return (
		<Expand open={chipsHeld}>
			<ul aria-label={t("attach.label")} className="relative flex flex-wrap gap-1.5 px-3 pt-3">
				<AnimatePresence
					initial={false}
					mode="popLayout"
					onExitComplete={() => {
						if ((useComposerDrafts.getState().attachments[tabId] ?? EMPTY_ATTACHMENTS).length === 0) setChipsHeld(false);
					}}
				>
					{attachments.map(item => (
						<AttachmentChip
							key={item.path}
							item={item}
							layoutKey={attachmentLayoutKey}
							onRemove={() => useComposerDrafts.getState().removeAttachment(tabId, item.path)}
						/>
					))}
				</AnimatePresence>
			</ul>
		</Expand>
	);
}
