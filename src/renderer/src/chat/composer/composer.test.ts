import { describe, expect, it, vi } from "vitest";
import type { SessionController } from "../../state/session";
import { fuzzyFiles, mentionAtCaret, mentionRanges } from "./fuzzy";
import { applyMode, btwShortcut, deliver, imageMessageBytes, tspComposerReason } from "./send";

describe("mentionAtCaret", () => {
	it("opens for an @ at omp's boundaries and excludes email addresses", () => {
		expect(mentionAtCaret("look at @src/ap", 15)).toEqual({ start: 8, query: "src/ap" });
		expect(mentionAtCaret("@", 1)).toEqual({ start: 0, query: "" });
		expect(mentionAtCaret("mail me@example", 15)).toBeNull();
	});

	it("closes once the caret leaves the token", () => {
		expect(mentionAtCaret("@src/app.ts done", 16)).toBeNull();
	});

	it("keeps quoted prefixes open across spaces and excludes their quote from the query", () => {
		for (const text of ['@"My Files/a', "@'My Files/a", 'see (@"My Files/a', '@"C:\\Users\\Jules\\My Files\\a']) {
			expect(mentionAtCaret(text, text.length)).toEqual({ start: text.indexOf("@"), query: text.slice(text.indexOf("@") + 2) });
		}
		expect(mentionAtCaret('@"', 2)).toEqual({ start: 0, query: "" });
		expect(mentionAtCaret('@"My Files/a" ', 14)).toBeNull();
		expect(mentionAtCaret('@"My Files/a"', 13)).toBeNull();
		expect(mentionAtCaret("me@'My Files/a", 14)).toBeNull();
	});
});

describe("mentionRanges", () => {
	it("finds each @path token, not email addresses", () => {
		const text = "fix @a.ts and me@x.com\n@b/c.md";
		expect(mentionRanges(text).map(range => text.slice(range.start, range.end))).toEqual(["@a.ts", "@b/c.md"]);
	});

	it("uses omp's quote and boundary rules for whole mention chips", () => {
		const tokens = ['@"/tmp/My Files/a.pdf"', "@'/tmp/My Files/b.pdf'", '@"C:\\Users\\Jules\\My Files\\a.pdf"', "@src/app.ts"];
		const text = `(${tokens[0]}) [${tokens[1]}] <${tokens[2]}> ${tokens[3]} me@x.com`;
		expect(mentionRanges(text).map(range => text.slice(range.start, range.end))).toEqual(tokens);
		for (const boundary of [" ", "\n", "(", "[", "{", "<", '"', "'", "`"]) {
			expect(mentionRanges(`${boundary}@a.ts`)).toEqual([{ start: boundary.length, end: boundary.length + 5 }]);
		}
		for (const prefix of ["me", "/", "-", ")", "a@"]) expect(mentionRanges(`${prefix}@a.ts`)).toEqual([]);
	});
});

describe("fuzzyFiles", () => {
	const files = ["src/renderer/src/chat/composer/Composer.tsx", "docs/composition.md", "src/main/index.ts", "compose.yml"];

	it("ranks a file-name match above a path spread across folders", () => {
		expect(fuzzyFiles(files, "composer")[0]?.path).toBe("src/renderer/src/chat/composer/Composer.tsx");
		expect(fuzzyFiles(files, "index")[0]?.path).toBe("src/main/index.ts");
	});

	it("drops paths missing a query character in order", () => {
		expect(fuzzyFiles(files, "zzz")).toEqual([]);
		expect(fuzzyFiles(files, "yml").map(match => match.path)).toEqual(["compose.yml"]);
	});

	it("matches reference full-sort ranking, scores, positions, and tie-breaks across 2,000+ paths", () => {
		const BOUNDARY = /[/_\-. ]/;
		const referenceFuzzy = (list: readonly string[], query: string, limit = 50) => {
			if (limit <= 0) return [];
			const needle = query.trim().toLowerCase();
			if (!needle) {
				return [...list]
					.sort((a, b) => a.length - b.length || a.localeCompare(b))
					.slice(0, limit)
					.map(path => ({ path, score: 0, positions: [] }));
			}
			const matches: Array<{ path: string; score: number; positions: number[] }> = [];
			for (const path of list) {
				const lower = path.toLowerCase();
				const nameStart = lower.lastIndexOf("/") + 1;
				const positions: number[] = [];
				let score = 0;
				let from = 0;
				let previous = -2;
				let ok = true;
				for (const char of needle) {
					const index = lower.indexOf(char, from);
					if (index < 0) {
						ok = false;
						break;
					}
					positions.push(index);
					if (index === previous + 1) score += 6;
					if (index === 0 || BOUNDARY.test(lower[index - 1] ?? "")) score += 8;
					if (index >= nameStart) score += 4;
					score -= Math.min(index - from, 10) * 0.2;
					previous = index;
					from = index + 1;
				}
				if (!ok) continue;
				if (lower.slice(nameStart).includes(needle)) score += 20;
				score -= path.length * 0.05;
				matches.push({ path, score, positions });
			}
			matches.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
			return matches.slice(0, limit);
		};

		const corpus: string[] = [
			"a.ts",
			"b.ts",
			"c.ts",
			"src/ui/motion.tsx",
			"src/renderer/src/ui/motion.tsx",
			"src/renderer/src/chat/composer/Composer.tsx",
			"src/renderer/src/chat/composer/ComposerTags.tsx",
			"src/renderer/src/chat/composer/fuzzy.ts",
		];
		const dirs = ["src/renderer/src/features", "src/main/omp", "src/shared/contracts", "docs/architecture", "scripts/dev"];
		const stems = ["motion", "composer", "session", "preview", "helper", "drafts", "layout", "render", "widget", "router"];
		const exts = [".ts", ".tsx", ".md", ".json", ".css"];
		for (let i = 0; i < 2200; i++) {
			const dir = dirs[i % dirs.length]!;
			const sub = `mod_${(i % 37).toString().padStart(2, "0")}`;
			const stem = stems[(i * 7) % stems.length]!;
			const ext = exts[(i * 3) % exts.length]!;
			const suffix = i % 5 === 0 ? "-v2" : i % 3 === 0 ? `_alt${i % 19}` : `_${i}`;
			corpus.push(`${dir}/${sub}/${stem}${suffix}${ext}`);
		}

		expect(fuzzyFiles(corpus, "motion", 0)).toEqual([]);
		expect(fuzzyFiles(corpus, "a", Number.NaN)).toEqual([]);
		expect(fuzzyFiles(corpus, "a", 0.5)).toEqual([]);
		expect(fuzzyFiles(corpus, "", Number.NaN)).toEqual([]);
		expect(fuzzyFiles(corpus, "", 0.5)).toEqual([]);
		expect(fuzzyFiles([], "motion", 40)).toEqual([]);

		for (const query of ["", "   ", "motion", "comp", "s/r/c", "ts", "mod_05", "alt1", "zzz_nope"]) {
			expect(fuzzyFiles(corpus, query, 40)).toEqual(referenceFuzzy(corpus, query, 40));
		}

		// Calling fuzzyFiles repeatedly on the same array reuses its WeakMap lowercased index without re-reading array elements.
		let zeroReads = 0;
		const tracked = new Proxy(corpus, {
			get(target, prop, receiver) {
				if (prop === "0") zeroReads++;
				return Reflect.get(target, prop, receiver);
			},
		});
		expect(fuzzyFiles(tracked, "motion", 20)).toEqual(referenceFuzzy(corpus, "motion", 20));
		expect(zeroReads).toBe(1);
		expect(fuzzyFiles(tracked, "comp", 20)).toEqual(referenceFuzzy(corpus, "comp", 20));
		expect(zeroReads).toBe(1);
	});
});

describe("applyMode", () => {
	it("prefixes like omp's editor without doubling an existing sigil", () => {
		expect(applyMode(" ls -la ", "shell")).toBe("!ls -la");
		expect(applyMode("!!git status", "shell")).toBe("!!git status");
		expect(applyMode("print(1)", "python")).toBe("$ print(1)");
		expect(applyMode("$$ x = 2", "python")).toBe("$$ x = 2");
		// `$HOME` is prose to omp, so Python mode still needs its own sigil.
		expect(applyMode("$HOME", "python")).toBe("$ $HOME");
		expect(applyMode("hello", null)).toBe("hello");
	});
});

describe("btwShortcut", () => {
	it("turns a ? draft into /btw from omp 19.0.0, as omp's editor does", () => {
		expect(btwShortcut("  ? why did the build fail ", "19.0.0")).toBe("/btw why did the build fail");
		expect(btwShortcut("?why", "19.1.0")).toBe("/btw why");
		expect(btwShortcut("?", "19.0.0")).toBeNull();
		expect(btwShortcut("why?", "19.0.0")).toBeNull();
		expect(btwShortcut("? why", "18.22.2")).toBeNull();
		expect(btwShortcut("? why", null)).toBeNull();
	});
});

describe("imageMessageBytes", () => {
	it("escapes paths the way omp un-escapes them and submits after the text", () => {
		expect(imageMessageBytes(["/tmp/Screen Shot (1).png", "/a/b.jpg"], "what is this?")).toBe(
			"\x1b[200~/tmp/Screen\\ Shot\\ \\(1\\).png /a/b.jpg\x1b[201~\x1b[200~what is this?\x1b[201~\r",
		);
	});

	it("never sends an empty paste (omp reads the clipboard on one)", () => {
		expect(imageMessageBytes(["/a.png"], "")).toBe("\x1b[200~/a.png\x1b[201~\r");
	});
});

describe("approval denial delivery", () => {
	it("steers an explanation while an approval is pending, including an idle collab snapshot", async () => {
		const steer = vi.fn();
		const send = vi.fn();
		const session = { getSnapshot: () => ({ working: false, guest: { uiRequest: { reqId: 7 } } }), steer, send } as unknown as SessionController;
		await deliver(session, "Read the scripts first.", [], true);
		expect(steer).toHaveBeenCalledExactlyOnceWith("Read the scripts first.", []);
		expect(send).not.toHaveBeenCalled();
	});
});

describe("semantic composer availability", () => {
	it("uses the localized question card hint for a matched hook without changing other overlay reasons", () => {
		const questionHint = "Answer the question card before sending a message.";
		expect(tspComposerReason({ transport: "tsp", tspAvailability: { available: false, reason: "main fallback", reasonCode: "matched-question" } }, questionHint)).toBe(questionHint);
		const reason = "Close the open omp menu before sending a message.";
		expect(tspComposerReason({ transport: "tsp", tspAvailability: { available: false, reason } }, questionHint)).toBe(reason);
		expect(tspComposerReason({ transport: "tsp", tspAvailability: { available: true, reason: null } }, questionHint)).toBeNull();
		expect(tspComposerReason({ transport: "classic" }, questionHint)).toBeNull();
		expect(tspComposerReason({ transport: "tsp", tspAvailability: { available: false, reason: "rich ask", reasonCode: "ask-editor" } }, questionHint, 7)).toBeNull();
		expect(tspComposerReason({ transport: "tsp", tspAvailability: { available: false, reason: "rich ask", reasonCode: "ask-editor" } }, questionHint)).toBe(questionHint);
		expect(tspComposerReason({ transport: "tsp", tspAvailability: { available: false, reason: "hook", reasonCode: "matched-question", questionReqId: 7 } }, questionHint, 7)).toBeNull();
		expect(tspComposerReason({ transport: "tsp", tspAvailability: { available: false, reason: "hook", reasonCode: "matched-question", questionReqId: 8 } }, questionHint, 7)).toBe(questionHint);
	});
});
