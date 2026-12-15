import type { ImageContent, RichTextPart, SessionEntry, TextContent } from "@oh-my-pi/pi-wire";
import { ArrowUUpLeft, Copy, GitFork } from "@phosphor-icons/react";
import { Fragment, type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCommand } from "../../registry/commands";
import { Dialog, DialogContent, IconButton, toast } from "../../ui";
import { MAX_PASTE_DEPTH, hasRichTextAtom, normalizeRichTextPart, safeFlattenRichText, userPromptVisibleText } from "./find";
import { MentionText } from "./MentionText";
import { contentText } from "./notices";
import { TranscriptTime, type TranscriptTimestamp } from "./TranscriptTime";

export function Notice({ children, timestamp }: { children: ReactNode; timestamp?: TranscriptTimestamp }): ReactNode {
	return (
		<div className="flex items-center gap-3 py-1 text-xs text-fg-faint" role="note">
			<span className="h-px flex-1 bg-border" />
			<span className="flex items-center gap-2">
				{children}
				<TranscriptTime timestamp={timestamp} />
			</span>
			<span className="h-px flex-1 bg-border" />
		</div>
	);
}

function renderRichTextNodes(input: unknown, depth: number, keyPrefix: string): { nodes: ReactNode[]; hasVisible: boolean } {
	const nodes: ReactNode[] = [];
	let hasVisible = false;
	const parts = safeFlattenRichText(input);
	parts.forEach((raw, index) => {
		const part = normalizeRichTextPart(raw);
		if (!part) return;
		const key = `${keyPrefix}:${index}`;
		switch (part.kind) {
			case "text":
				nodes.push(<MentionText key={key} text={part.text} />);
				if (part.text.trim().length > 0) hasVisible = true;
				break;
			case "secret":
				nodes.push(
					<span key={key} className="inline-flex items-center rounded-sm bg-warn/15 px-1.5 font-mono text-xs font-medium text-warn">
						{part.label}
					</span>,
				);
				hasVisible = true;
				break;
			case "image":
			case "video":
			case "audio":
				nodes.push(
					<span key={key} title={part.title} className="inline-flex items-center rounded-sm border border-border bg-raised px-1.5 font-mono text-xs text-fg-muted">
						{part.label}
					</span>,
				);
				hasVisible = true;
				break;
			case "paste": {
				if (depth < MAX_PASTE_DEPTH) {
					const inner = renderRichTextNodes(part.content, depth + 1, `${key}:p`);
					if (inner.hasVisible) {
						nodes.push(<Fragment key={key}>{inner.nodes}</Fragment>);
						hasVisible = true;
						break;
					}
				}
				nodes.push(
					<span key={key} className="inline-flex items-center rounded-sm border border-border bg-raised px-1.5 font-mono text-xs text-fg-muted">
						{part.fallbackLabel}
					</span>,
				);
				hasVisible = true;
				break;
			}
			case "model":
			case "mention":
				nodes.push(
					<span key={key} title={part.title} className="inline-flex items-center rounded-sm bg-accent-muted px-1.5 text-xs font-medium text-accent">
						{part.label}
					</span>,
				);
				hasVisible = true;
				break;
			case "skill":
				nodes.push(
					<span key={key} className="inline-flex items-center rounded-sm bg-accent-muted px-1.5 text-xs font-medium text-accent">
						{part.label}
					</span>,
				);
				hasVisible = true;
				break;
		}
	});
	return { nodes, hasVisible };
}

function UserContent({ content, richText }: { content: string | readonly (TextContent | ImageContent)[]; richText?: readonly RichTextPart[] }): ReactNode {
	const { t } = useTranslation("chat");
	const [previewIndex, setPreviewIndex] = useState<number | null>(null);
	// Saved sessions keep image data in omp's blob store (`blob:sha256:...`), which this row does not load; such images
	// get no thumbnail, and a message holding only those gets no empty thumbnail row.
	const images = typeof content === "string" ? [] : content.filter((block): block is ImageContent => block.type === "image" && !block.data.startsWith("blob:"));
	const text = contentText(content);
	const structured = hasRichTextAtom(richText) ? renderRichTextNodes(richText, 0, "rt").nodes : null;
	const previewImage = previewIndex !== null ? images[previewIndex] : undefined;
	return (
		<>
			{images.length > 0 && (
				<div className="mb-2 flex flex-wrap gap-2">
					{images.map((image, index) => (
						<button
							key={index}
							type="button"
							aria-label={t("viewAttachedImage", { number: index + 1 })}
							onClick={() => setPreviewIndex(index)}
							className="overflow-hidden rounded-md border border-border bg-panel transition-[border-color] duration-(--dur-fast) hover:border-border-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
						>
							<img
								src={`data:${image.mimeType};base64,${image.data}`}
								alt={t("attachedImage", { number: index + 1 })}
								className="block size-12 object-cover"
							/>
						</button>
					))}
				</div>
			)}
			<p className="selectable text-base whitespace-pre-wrap text-fg">{structured ?? <MentionText text={text} />}</p>
			{previewIndex !== null && previewImage && (
				<Dialog open onOpenChange={open => !open && setPreviewIndex(null)}>
					<DialogContent title={t("attachedImage", { number: previewIndex + 1 })} size="lg">
						<img
							src={`data:${previewImage.mimeType};base64,${previewImage.data}`}
							alt={t("attachedImage", { number: previewIndex + 1 })}
							className="mx-auto max-h-[75vh] max-w-full rounded-md object-contain"
						/>
					</DialogContent>
				</Dialog>
			)}
		</>
	);
}

export function UserMessage({ entry, onCommand, from }: { entry: SessionEntry; onCommand?: (command: string, entryId: string) => void; from?: string }): ReactNode {
	const { t } = useTranslation("chat");
	const content = entry.type === "message" && entry.message.role === "user" ? entry.message.content : entry.type === "custom_message" ? entry.content : "";
	const richText = entry.type === "message" && entry.message.role === "user" ? entry.message.richText : undefined;
	const run = (id: string) => onCommand?.(id, entry.id);
	return (
		<div className="group flex flex-col items-end gap-1">
			<div className="flex items-center gap-2 text-xs text-fg-faint">
				<TranscriptTime timestamp={entry.timestamp} />
				<span className="font-medium text-fg-muted">{from ? t("from", { name: from }) : t("you")}</span>
			</div>
			<div className="max-w-[85%] min-w-0 rounded-lg border border-border bg-inset px-4 py-3 [overflow-wrap:anywhere]">
				{/* A long URL or path wraps inside the bubble instead of running past its edge. */}
				<UserContent content={content} richText={richText} />
			</div>
			<div className="flex gap-0.5 opacity-0 transition-opacity duration-(--dur) group-focus-within:opacity-100 group-hover:opacity-100">
				{onCommand && getCommand("chat.rewindTo") && <IconButton label={t("rewind")} icon={<ArrowUUpLeft />} size="sm" onClick={() => run("chat.rewindTo")} />}
				{onCommand && getCommand("chat.forkFrom") && <IconButton label={t("fork")} icon={<GitFork />} size="sm" onClick={() => run("chat.forkFrom")} />}
				<IconButton
					label={t("copy")}
					icon={<Copy />}
					size="sm"
					onClick={() => void navigator.clipboard.writeText(userPromptVisibleText(content, richText)).then(() => toast({ tone: "ok", message: t("copied") }))}
				/>
			</div>
		</div>
	);
}
