/**
 * Copy target extraction for assistant messages: separates prose, non-shell fenced
 * code blocks, shell fences / bash tool commands, and links.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-wire";
import { replyText } from "./turns";

export interface AssistantCopyTargets {
	message: string | null;
	code: string | null;
	command: string | null;
	link: string | null;
}

const SHELL_FENCE_LANGS = new Set([
	"bash",
	"sh",
	"zsh",
	"shell",
	"fish",
	"powershell",
	"pwsh",
	"cmd",
	"console",
]);

const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;

function cleanExtractedUrl(raw: string): string | null {
	let url = raw.replace(/[.,;:!?'"`>\]]+$/, "");
	while (url.endsWith(")")) {
		const opens = (url.match(/\(/g) ?? []).length;
		const closes = (url.match(/\)/g) ?? []).length;
		if (closes <= opens) break;
		url = url.slice(0, -1).replace(/[.,;:!?'"`>\]]+$/, "");
	}
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		return url;
	} catch {
		return null;
	}
}

function addUnique(list: string[], seen: Set<string>, value: string): void {
	if (!value || seen.has(value)) return;
	seen.add(value);
	list.push(value);
}

function extractFencesFromText(
	text: string,
	codes: string[],
	seenCodes: Set<string>,
	commands: string[],
	seenCommands: Set<string>,
): void {
	const lines = text.split(/\r?\n/);
	let fenceChar: "`" | "~" | null = null;
	let fenceLen = 0;
	let fenceLang = "";
	let buffer: string[] = [];

	const flush = () => {
		const body = buffer.join("\n").replace(/^\n+|\n+$/g, "");
		if (body.trim().length > 0) {
			if (SHELL_FENCE_LANGS.has(fenceLang)) {
				addUnique(commands, seenCommands, body.trim());
			} else {
				addUnique(codes, seenCodes, body);
			}
		}
		fenceChar = null;
		fenceLen = 0;
		fenceLang = "";
		buffer = [];
	};

	for (const line of lines) {
		if (!fenceChar) {
			const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
			if (open) {
				const marker = open[1]!;
				const char = marker[0] as "`" | "~";
				const info = open[2] ?? "";
				// Backtick info strings cannot contain backticks in CommonMark (rules out inline spans).
				if (char === "`" && info.includes("`")) continue;
				fenceChar = char;
				fenceLen = marker.length;
				fenceLang = info.trim().split(/[\s{]/, 1)[0]?.toLowerCase() ?? "";
				buffer = [];
			}
			continue;
		}
		const trimmed = line.replace(/^ {0,3}/, "");
		if (
			trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
			new RegExp(`^\\${fenceChar}{${fenceLen},}\\s*$`).test(trimmed)
		) {
			flush();
		} else {
			buffer.push(line);
		}
	}

	if (fenceChar) flush();
}

/** Visible assistant prose/reply text joined across text, narration, and reply-write blocks. */
export function assistantMessageText(message: Pick<AssistantMessage, "content">): string {
	const parts: string[] = [];
	for (const block of message.content) {
		const text = replyText(block);
		if (text && text.trim().length > 0) parts.push(text.trim());
	}
	return parts.join("\n\n");
}

/** Available copy targets for an assistant message. */
export function assistantCopyTargets(message: Pick<AssistantMessage, "content">): AssistantCopyTargets {
	const full = assistantMessageText(message);
	const codes: string[] = [];
	const seenCodes = new Set<string>();
	const commands: string[] = [];
	const seenCommands = new Set<string>();
	const links: string[] = [];
	const seenLinks = new Set<string>();

	for (const block of message.content) {
		const text = replyText(block);
		if (text) {
			extractFencesFromText(text, codes, seenCodes, commands, seenCommands);
			URL_RE.lastIndex = 0;
			for (const match of text.matchAll(URL_RE)) {
				const cleaned = cleanExtractedUrl(match[0]);
				if (cleaned) addUnique(links, seenLinks, cleaned);
			}
		}
		if (block.type === "toolCall" && (block.name === "bash" || block.name === "shell")) {
			const cmd = block.arguments.command;
			if (typeof cmd === "string" && cmd.trim().length > 0) {
				addUnique(commands, seenCommands, cmd.trim());
			}
		}
	}

	return {
		message: full || null,
		code: codes.length > 0 ? codes.join("\n\n") : null,
		command: commands.length > 0 ? commands.join("\n\n") : null,
		link: links.length > 0 ? links.join("\n") : null,
	};
}
