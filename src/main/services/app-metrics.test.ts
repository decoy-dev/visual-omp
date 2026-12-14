import { describe, expect, it, vi } from "vitest";
import { AppMetricsSampler, ChildMemoryTracker, normalizeLivePids, sampleProcessRssBytes } from "./app-metrics";

const metric = (pid: number, seconds: number, workingSetSize = 1024, creationTime = 1) => ({ pid, creationTime, cpu: { cumulativeCPUUsage: seconds, percentCPUUsage: 999 }, memory: { workingSetSize } });

describe("AppMetricsSampler", () => {
	it("uses cumulative CPU seconds across app processes and converts working-set KiB to bytes", () => {
		let now = 1000;
		const read = vi.fn().mockReturnValue([metric(1, 10, 2048), metric(2, 5), metric(3, 0), metric(4, 1)]);
		const sampler = new AppMetricsSampler(read, 8, () => now);
		expect(sampler.sample()).toEqual({ cpuPercent: null, memoryBytes: 5 * 1024 ** 2 });
		now = 3000;
		read.mockReturnValue([metric(1, 12), metric(2, 6), metric(3, 0.5), metric(4, 1.5)]);
		expect(sampler.sample()).toEqual({ cpuPercent: 25, memoryBytes: 4 * 1024 ** 2 });
		now = 5000;
		expect(sampler.sample().cpuPercent).toBe(0);
		expect(sampler.sample(true).cpuPercent).toBeNull();
	});

	it.each([[], null, undefined, {}, [null], [{ pid: 1 }]])("keeps empty or malformed native output unavailable: %j", metrics => {
		const sampler = new AppMetricsSampler(() => metrics, 8);
		expect(sampler.sample()).toEqual({ cpuPercent: null, memoryBytes: null });
		expect(sampler.sample()).toEqual({ cpuPercent: null, memoryBytes: null });
	});

	it.each([undefined, null, -1, NaN, Infinity, "12"])("rejects invalid CPU fields without hiding valid RAM: %j", seconds => {
		let at = 0;
		const sampler = new AppMetricsSampler(() => [{ ...metric(1, 1), cpu: { cumulativeCPUUsage: seconds } }], 8, () => at += 2000);
		expect(sampler.sample()).toEqual({ cpuPercent: null, memoryBytes: 1024 ** 2 });
		expect(sampler.sample().cpuPercent).toBeNull();
	});

	it.each([undefined, null, -1, NaN, Infinity, 1.5, "12"])("rejects partial RAM totals: %j", workingSetSize => {
		const sampler = new AppMetricsSampler(() => [metric(1, 1), { ...metric(2, 1), memory: { workingSetSize } }], 8);
		expect(sampler.sample().memoryBytes).toBeNull();
	});

	it("does not bridge process creation, PID reuse, missing readings, counter rollback or failures", () => {
		let at = 0;
		const read = vi.fn().mockReturnValue([metric(1, 1)]);
		const sampler = new AppMetricsSampler(read, 2, () => at += 2000);
		sampler.sample();
		read.mockReturnValue([metric(1, 2, 1024, 2)]);
		expect(sampler.sample().cpuPercent).toBeNull();
		read.mockReturnValue([metric(1, 3, 1024, 2), metric(2, 0)]);
		expect(sampler.sample().cpuPercent).toBeNull();
		read.mockReturnValue([metric(1, 4, 1024, 2)]);
		expect(sampler.sample().cpuPercent).toBeNull();
		read.mockReturnValue([metric(1, 2, 1024, 2)]);
		expect(sampler.sample().cpuPercent).toBeNull();
		read.mockImplementationOnce(() => { throw new Error("native failure"); });
		expect(sampler.sample()).toEqual({ cpuPercent: null, memoryBytes: null });
		expect(sampler.sample().cpuPercent).toBeNull();
		read.mockReturnValue([metric(1, 3, 1024, 2)]);
		expect(sampler.sample().cpuPercent).toBe(25);
	});

	it("refuses duplicate identities and invalid capacity, and bounds capacity percent", () => {
		let at = 0;
		const read = vi.fn().mockReturnValue([metric(1, 0)]);
		const sampler = new AppMetricsSampler(read, 1, () => at += 2000);
		sampler.sample();
		read.mockReturnValue([metric(1, 3)]);
		expect(sampler.sample().cpuPercent).toBe(100);
		read.mockReturnValue([metric(1, 4), metric(1, 4)]);
		expect(sampler.sample().cpuPercent).toBeNull();
		const invalid = new AppMetricsSampler(read, 0, () => at += 2000);
		invalid.sample();
		expect(invalid.sample().cpuPercent).toBeNull();
	});

	it.each([NaN, Infinity, -1, 0, 1000])("leaves a nonfinite or non-increasing clock interval unavailable and recovers: %s", badAt => {
		let at = 1000;
		let seconds = 0;
		const sampler = new AppMetricsSampler(() => [metric(1, seconds++)], 2, () => at);
		expect(sampler.sample().cpuPercent).toBeNull();
		at = badAt;
		expect(sampler.sample().cpuPercent).toBeNull();
		at = 7000;
		sampler.sample();
		at = 9000;
		expect(sampler.sample().cpuPercent).toBe(25);
	});
});

describe("Child omp RSS sampling (A-45)", () => {
	it("normalizes and deduplicates PIDs and avoids spawning when empty", async () => {
		expect(normalizeLivePids([0, -4, 12.5, 42, 10, 42, Number.NaN])).toEqual([10, 42]);
		const readProcStatus = vi.fn();
		const execCommand = vi.fn();
		expect(await sampleProcessRssBytes([], { platform: "linux", readProcStatus, execCommand })).toBe(0);
		expect(readProcStatus).not.toHaveBeenCalled();
		expect(execCommand).not.toHaveBeenCalled();
	});

	it("sums Linux /proc/<pid>/status VmRSS values in bytes and ignores exited ENOENT PIDs", async () => {
		const readProcStatus = vi.fn(async (pid: number) => {
			if (pid === 101) return "Name:\tomp\nVmRSS:\t   12345 kB\n";
			if (pid === 202) throw Object.assign(new Error("gone"), { code: "ENOENT" });
			return "Name:\tomp\nVmRSS:\t1000 kB\n";
		});
		expect(await sampleProcessRssBytes([101, 202, 303, 101], { platform: "linux", readProcStatus })).toBe((12345 + 1000) * 1024);
		expect(readProcStatus).toHaveBeenCalledTimes(3);
	});

	it("batches macOS ps output and Windows powershell output into one call", async () => {
		const darwinExec = vi.fn(async () => " 2048\n4096 \n");
		expect(await sampleProcessRssBytes([12, 34], { platform: "darwin", execCommand: darwinExec })).toBe(6144 * 1024);
		expect(darwinExec).toHaveBeenCalledWith("/bin/ps", ["-o", "rss=", "-p", "12,34"], 2_000);

		const winExec = vi.fn(async () => "1048576\r\n");
		expect(await sampleProcessRssBytes([12, 34], { platform: "win32", execCommand: winExec })).toBe(1048576);
		expect(winExec).toHaveBeenCalledTimes(1);
	});

	it("caches child RSS asynchronously across TTL in ChildMemoryTracker", async () => {
		let now = 0;
		let pids = [11, 22];
		const readRss = vi.fn(async (list: readonly number[]) => list.length * 50_000_000);
		const tracker = new ChildMemoryTracker(() => pids, readRss, 2_000, () => now);

		expect(tracker.peek()).toEqual({ ompMemoryBytes: null, ompProcessCount: 2 });
		expect(readRss).toHaveBeenCalledTimes(1);
		await Promise.resolve();
		await Promise.resolve();
		expect(tracker.peek()).toEqual({ ompMemoryBytes: 100_000_000, ompProcessCount: 2 });

		now = 1_500;
		expect(tracker.peek()).toEqual({ ompMemoryBytes: 100_000_000, ompProcessCount: 2 });
		expect(readRss).toHaveBeenCalledTimes(1);

		now = 2_500;
		tracker.peek();
		expect(readRss).toHaveBeenCalledTimes(2);

		pids = [];
		expect(tracker.peek()).toEqual({ ompMemoryBytes: 0, ompProcessCount: 0 });
	});
});
