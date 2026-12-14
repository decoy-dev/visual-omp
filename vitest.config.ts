import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative, resolve } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";
import { tspFixturesPlugin } from "./scripts/vitest-tsp-fixtures";

const LIVE_TESTS = [
	"src/**/*.live.test.ts",
	"src/**/*.live.test.tsx",
	"test-support/**/*.live.test.ts",
	"test-support/**/*.live.test.tsx",
	"test-support/tsp/main/ui-gate.test.ts",
];

const UI_GATE_TEST = "test-support/tsp/main/ui-gate.test.ts";

/** Partition unit tests declaring `@vitest-environment happy-dom` into `unit-dom` without forcing pure Node renderer tests into a DOM environment. */
function collectDomTests(roots: readonly string[]): string[] {
	const domFiles: string[] = [];
	const header = Buffer.alloc(1024);
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!/\.test\.tsx?$/.test(entry.name) || /\.live\.test\.tsx?$/.test(entry.name)) continue;
			const rel = relative(__dirname, full).replaceAll("\\", "/");
			if (rel === UI_GATE_TEST) continue;
			const fd = openSync(full, "r");
			try {
				const bytes = readSync(fd, header, 0, header.length, 0);
				if (/@vitest-environment\s+happy-dom\b/.test(header.toString("utf8", 0, bytes))) {
					domFiles.push(rel);
				}
			} finally {
				closeSync(fd);
			}
		}
	};
	for (const root of roots) walk(resolve(__dirname, root));
	return domFiles.sort();
}

const DOM_TESTS = collectDomTests(["src", "scripts", "test-support"]);
const CPUS = availableParallelism();
const DEFAULT_MAX_WORKERS = CPUS <= 2 ? CPUS : CPUS - 1;

export default defineConfig({
	plugins: [tspFixturesPlugin(resolve(__dirname, "src/main/omp/tsp/fixtures"))],
	resolve: {
		alias: {
			"@shared": resolve(__dirname, "src/shared"),
			"@": resolve(__dirname, "src/renderer/src"),
			"@oh-my-pi/pi-wire": resolve(__dirname, "src/shared/wire/index.ts"),
			"@oh-my-pi/pi-utils/marked": "marked",
			"@oh-my-pi/pi-utils/math-delimiters": resolve(__dirname, "src/renderer/src/collab/math-delimiters.ts"),
		},
	},
	test: {
		passWithNoTests: true,
		maxWorkers: DEFAULT_MAX_WORKERS,
		projects: [
			{
				extends: true,
				test: {
					name: "unit-node",
					environment: "node",
					pool: "forks",
					include: ["src/**/*.test.ts", "src/**/*.test.tsx", "scripts/**/*.test.ts", "test-support/**/*.test.ts", "test-support/**/*.test.tsx"],
					exclude: [...configDefaults.exclude, ...LIVE_TESTS, ...DOM_TESTS],
				},
			},
			{
				extends: true,
				test: {
					name: "unit-dom",
					environment: "happy-dom",
					pool: "threads",
					setupFiles: ["src/test/setup-dom.ts"],
					include: DOM_TESTS,
					exclude: [...configDefaults.exclude, ...LIVE_TESTS],
				},
			},
			{
				extends: true,
				test: {
					name: "live",
					environment: "node",
					pool: "forks",
					include: LIVE_TESTS,
					exclude: [...configDefaults.exclude],
				},
			},
		],
	},
});
