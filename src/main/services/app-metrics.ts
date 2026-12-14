import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { AppMetrics } from "@shared/contracts/app-metrics";

const unavailable = (): AppMetrics => ({ cpuPercent: null, memoryBytes: null });
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

interface Baseline {
	at: number;
	cpu: Map<string, number>;
}

/** Native metrics sampler for Electron's own processes; no timers or renderer-visible process identities. */
export class AppMetricsSampler {
	private baseline: Baseline | null = null;

	constructor(private readonly read: () => unknown, private readonly logicalCpus: number, private readonly now: () => number = () => performance.now()) {}

	reset(): void {
		this.baseline = null;
	}

	sample(reset = false): AppMetrics {
		if (reset) this.reset();
		let metrics: unknown;
		try { metrics = this.read(); } catch { this.reset(); return unavailable(); }
		if (!Array.isArray(metrics) || metrics.length === 0) { this.reset(); return unavailable(); }
		const at = this.now();
		const cpu = new Map<string, number>();
		let cpuValid = true;
		let memoryBytes = 0;
		let memoryValid = true;
		for (const metric of metrics) {
			const process = record(metric);
			const workingSet = record(process.memory).workingSetSize;
			if (nonnegative(workingSet) && Number.isInteger(workingSet)) memoryBytes += workingSet * 1024;
			else memoryValid = false;
			const cumulative = record(process.cpu).cumulativeCPUUsage;
			if (!Number.isInteger(process.pid) || !nonnegative(process.pid) || process.pid === 0 || !nonnegative(process.creationTime) || !nonnegative(cumulative)) {
				cpuValid = false;
				continue;
			}
			const key = `${process.pid}:${process.creationTime}`;
			if (cpu.has(key)) cpuValid = false;
			cpu.set(key, cumulative);
		}
		let cpuPercent: number | null = null;
		const previous = this.baseline;
		// Electron's percentCPUUsage docs/types do not specify core normalization. Use its
		// documented cumulative CPU seconds instead: delta / elapsed seconds / logical CPUs.
		// https://www.electronjs.org/docs/latest/api/structures/cpu-usage
		if (cpuValid && previous && nonnegative(at) && at > previous.at && Number.isInteger(this.logicalCpus) && this.logicalCpus > 0 && cpu.size === previous.cpu.size) {
			let delta = 0;
			let comparable = true;
			for (const [key, seconds] of cpu) {
				const before = previous.cpu.get(key);
				if (before === undefined || seconds < before) { comparable = false; break; }
				delta += seconds - before;
			}
			const percent = delta / ((at - previous.at) / 1000) / this.logicalCpus * 100;
			if (comparable && Number.isFinite(percent)) cpuPercent = Math.min(100, percent);
		}
		this.baseline = cpuValid && nonnegative(at) ? { at, cpu } : null;
		return { cpuPercent, memoryBytes: memoryValid && Number.isSafeInteger(memoryBytes) ? memoryBytes : null };
	}
}

export interface SampleProcessRssDeps {
	platform?: NodeJS.Platform;
	readProcStatus?: (pid: number) => Promise<string>;
	execCommand?: (file: string, args: string[], timeoutMs: number) => Promise<string>;
}

function defaultExecCommand(file: string, args: string[], timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(file, args, { timeout: timeoutMs, encoding: "utf8", windowsHide: true }, (error, stdout) => {
			if (error) reject(error);
			else resolve(stdout);
		});
	});
}

export function normalizeLivePids(pids: readonly number[]): number[] {
	const unique = new Set<number>();
	for (const pid of pids) {
		if (Number.isSafeInteger(pid) && pid > 0) unique.add(pid);
	}
	return [...unique].sort((a, b) => a - b);
}

/** Sample resident memory in bytes across live child PIDs without throwing. Returns 0 when `pids` is empty. */
export async function sampleProcessRssBytes(pids: readonly number[], deps?: SampleProcessRssDeps): Promise<number | null> {
	const livePids = normalizeLivePids(pids);
	if (livePids.length === 0) return 0;
	const platform = deps?.platform ?? process.platform;
	if (platform === "linux") {
		const readStatus = deps?.readProcStatus ?? ((pid: number) => readFile(`/proc/${pid}/status`, "utf8"));
		const results = await Promise.allSettled(livePids.map(pid => readStatus(pid)));
		let totalBytes = 0;
		let readCount = 0;
		let unexpectedFailures = 0;
		for (const result of results) {
			if (result.status === "rejected") {
				const code = (result.reason as NodeJS.ErrnoException | undefined)?.code;
				if (code !== "ENOENT" && code !== "ESRCH") unexpectedFailures++;
				continue;
			}
			const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(result.value);
			if (!match) continue;
			const kib = Number.parseInt(match[1]!, 10);
			if (Number.isFinite(kib) && kib >= 0) {
				totalBytes += kib * 1024;
				readCount++;
			}
		}
		if (readCount === 0 && unexpectedFailures > 0) return null;
		return Number.isSafeInteger(totalBytes) ? totalBytes : null;
	}

	const runExec = deps?.execCommand ?? defaultExecCommand;
	if (platform === "win32") {
		try {
			const pidList = livePids.join(",");
			const stdout = await runExec(
				"powershell.exe",
				["-NoProfile", "-NonInteractive", "-Command", `$p=@(${pidList}); (Get-Process -Id $p -ErrorAction SilentlyContinue | Measure-Object -Property WorkingSet64 -Sum).Sum`],
				3_000,
			);
			const trimmed = stdout.trim();
			if (!trimmed) return 0;
			const bytes = Number.parseInt(trimmed, 10);
			return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
		} catch {
			return null;
		}
	}

	try {
		const stdout = await runExec("/bin/ps", ["-o", "rss=", "-p", livePids.join(",")], 2_000);
		let totalBytes = 0;
		for (const line of stdout.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			const kib = Number.parseInt(trimmed, 10);
			if (Number.isSafeInteger(kib) && kib >= 0) totalBytes += kib * 1024;
		}
		return Number.isSafeInteger(totalBytes) ? totalBytes : null;
	} catch {
		return null;
	}
}

/** Caches non-blocking async RSS snapshots so `app:metrics` stays instant while tracking child omp RAM. */
export class ChildMemoryTracker {
	private cachedBytes: number | null = null;
	private cachedKey = "";
	private lastAt = Number.NEGATIVE_INFINITY;
	private inFlightKey: string | null = null;
	private generation = 0;

	constructor(
		private readonly getPids: () => readonly number[],
		private readonly readRss: (pids: readonly number[]) => Promise<number | null> = sampleProcessRssBytes,
		private readonly ttlMs = 2_000,
		private readonly now: () => number = () => performance.now(),
	) {}

	reset(): void {
		this.generation++;
		this.cachedBytes = null;
		this.cachedKey = "";
		this.lastAt = Number.NEGATIVE_INFINITY;
		this.inFlightKey = null;
	}

	peek(): { ompMemoryBytes: number | null; ompProcessCount: number } {
		const pids = normalizeLivePids(this.getPids());
		if (pids.length === 0) {
			if (this.cachedKey !== "" || this.cachedBytes !== null) {
				this.generation++;
				this.cachedBytes = null;
				this.cachedKey = "";
				this.lastAt = Number.NEGATIVE_INFINITY;
				this.inFlightKey = null;
			}
			return { ompMemoryBytes: 0, ompProcessCount: 0 };
		}
		const key = pids.join(",");
		if (this.cachedKey !== key) {
			this.cachedKey = key;
			this.cachedBytes = null;
			this.lastAt = Number.NEGATIVE_INFINITY;
		}
		const currentAt = this.now();
		if (this.inFlightKey !== key && currentAt - this.lastAt >= this.ttlMs) {
			const gen = this.generation;
			this.inFlightKey = key;
			void this.readRss(pids).then(
				bytes => {
					if (this.generation !== gen) return;
					if (this.inFlightKey === key) this.inFlightKey = null;
					if (this.cachedKey !== key) return;
					this.cachedBytes = bytes;
					this.lastAt = this.now();
				},
				() => {
					if (this.generation !== gen) return;
					if (this.inFlightKey === key) this.inFlightKey = null;
					if (this.cachedKey !== key) return;
					this.cachedBytes = null;
					this.lastAt = this.now();
				},
			);
		}
		return { ompMemoryBytes: this.cachedBytes, ompProcessCount: pids.length };
	}
}

let ompPidSource: (() => readonly number[]) | null = null;

/** Register live child omp PIDs from host-registry without introducing Electron/host dependencies into metrics services. */
export function setOmpPidSource(source: (() => readonly number[]) | null): void {
	ompPidSource = source;
}

export function getOmpPids(): number[] {
	return ompPidSource ? normalizeLivePids(ompPidSource()) : [];
}
