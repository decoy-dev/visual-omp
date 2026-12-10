import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

export const TSP_FIXTURES_VIRTUAL_ID = "virtual:vomp-tsp-fixtures";
const TSP_FIXTURES_RESOLVED_ID = `\0${TSP_FIXTURES_VIRTUAL_ID}`;

/**
 * Serves TSP fixture recordings synchronously on demand during Vitest runs so test files
 * do not eagerly glob hundreds of `?raw` JSONL modules, while keeping renderer and shared
 * TypeScript modules free of `node:*` imports under `tsconfig.web.json` (`"types": []`).
 */
export function tspFixturesPlugin(
	fixturesRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../src/main/omp/tsp/fixtures"),
): Plugin {
	const root = resolve(fixturesRoot);
	return {
		name: "vomp:tsp-fixtures",
		resolveId(id) {
			if (id === TSP_FIXTURES_VIRTUAL_ID) return TSP_FIXTURES_RESOLVED_ID;
			return null;
		},
		load(id) {
			if (id !== TSP_FIXTURES_RESOLVED_ID) return null;
			return [
				'import { readFileSync } from "node:fs";',
				'import { isAbsolute, relative, resolve } from "node:path";',
				`const fixturesRoot = ${JSON.stringify(root)};`,
				"const cache = new Map();",
				"export function readTspFixture(relativePath) {",
				'	if (typeof relativePath !== "string" || !relativePath || relativePath.includes("\\0")) {',
				'		throw new Error(`Invalid TSP fixture path: ${String(relativePath)}`);',
				"	}",
				'	const normalized = relativePath.replaceAll("\\\\", "/");',
				'	if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized) || isAbsolute(relativePath)) {',
				'		throw new Error(`Invalid TSP fixture path: ${relativePath}`);',
				"	}",
				"	const target = resolve(fixturesRoot, normalized);",
				"	const rel = relative(fixturesRoot, target);",
				'	if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\\\") || isAbsolute(rel)) {',
				'		throw new Error(`Invalid TSP fixture path: ${relativePath}`);',
				"	}",
				"	const cached = cache.get(normalized);",
				"	if (cached !== undefined) return cached;",
				"	try {",
				'		const text = readFileSync(target, "utf8");',
				"		cache.set(normalized, text);",
				"		return text;",
				"	} catch (error) {",
				'		if (error && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EISDIR")) {',
				"			return undefined;",
				"		}",
				"		throw error;",
				"	}",
				"}",
			].join("\n");
		},
	};
}
