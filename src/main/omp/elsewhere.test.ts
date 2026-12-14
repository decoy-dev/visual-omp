import type * as ChildProcessModule from "node:child_process";
import type * as FsPromisesModule from "node:fs/promises";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ExecutableModule from "../services/executable";
import { sessionOwnership } from "./elsewhere";
import { leaseMemoryName } from "./lease-name";

const mocks = vi.hoisted(() => ({
	env: {} as NodeJS.ProcessEnv,
	hosts: [] as { pid: number; sessionId: string; phase: string; sessionFile?: string }[],
	omp: { found: true, path: null as string | null, version: "19.4.11" as string | null },
	run: vi.fn(),
	sockets: null as string | Error | null,
	leases: "",
	leaseMode: 0o700,
	actualExecutableSearch: false,
}));
vi.mock("node:child_process", async importOriginal => {
	const actual = await importOriginal<typeof ChildProcessModule>();
	return { ...actual, execFile: (...args: unknown[]) => mocks.run(...args) };
});
vi.mock("node:fs/promises", async importOriginal => {
	const actual = await importOriginal<typeof FsPromisesModule>();
	return { ...actual,
		// The Darwin branch checks Unix permissions, which Windows directories do not expose.
		lstat: async (...args: Parameters<typeof FsPromisesModule.lstat>) => {
			const entry = await actual.lstat(...args);
			return args[0] === mocks.leases ? Object.assign(entry, { mode: (Number(entry.mode) & ~0o777) | mocks.leaseMode }) : entry;
		},
		readFile: (...args: Parameters<typeof FsPromisesModule.readFile>) =>
			args[0] === "/proc/net/unix" && mocks.sockets !== null
				? (mocks.sockets instanceof Error ? Promise.reject(mocks.sockets) : Promise.resolve(mocks.sockets))
				: actual.readFile(...args) };
});
vi.mock("../env", () => ({ userEnv: async () => mocks.env }));
vi.mock("../services/executable", async importOriginal => {
	const actual = await importOriginal<typeof ExecutableModule>();
	return { ...actual, resolveExecutable: (command: string, env: NodeJS.ProcessEnv) =>
		mocks.actualExecutableSearch ? actual.resolveExecutable(command, env) : Promise.resolve(`/system-tools/${command}`) };
});
vi.mock("./host", () => ({ listHosts: () => mocks.hosts }));
vi.mock("./locate", () => ({ ompStatus: async () => mocks.omp }));

let root: string;
let file: string;
let leases: string;
const platform = process.platform;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "vomp-ownership-"));
	file = join(root, "source.jsonl");
	leases = join(root, "leases");
	mocks.leases = leases;
	mocks.leaseMode = 0o700;
	await mkdir(leases, { mode: 0o700 });
	await writeFile(file, `${JSON.stringify({ type: "title", title: "Chat" })}\n${JSON.stringify({ type: "session", id: "source-id" })}\n`);
	mocks.env = { PI_CODING_AGENT_DIR: root, PI_TEST_SESSION_OWNERS_DIR: leases };
	mocks.hosts = [];
	mocks.omp = { found: true, path: join(root, "omp"), version: "19.4.11" };
	mocks.sockets = null;
	mocks.actualExecutableSearch = false;
	mocks.run.mockReset();
	mocks.run.mockImplementation((_command, _args, _options, callback) => callback(null, "", ""));
	Object.defineProperty(process, "platform", { value: "darwin" });
});
afterEach(async () => {
	Object.defineProperty(process, "platform", { value: platform });
	await rm(root, { recursive: true, force: true });
});

it("treats a persistent sidecar with no holder as free without running legacy process checks", async () => {
	await writeFile(join(leases, "source-id.lock"), "");
	expect((await sessionOwnership([file])).get(file)).toBe("free");
	expect(mocks.run.mock.calls.map(call => call[0])).toEqual(["/system-tools/lsof"]);
	expect(mocks.run.mock.calls[0]?.[1]).toContain(join(leases, "source-id.lock"));
	expect(mocks.run.mock.calls[0]?.[2]).toMatchObject({ timeout: 5000, windowsHide: true });
});

it("finds an external lease holder even when the session itself has no writable descriptor", async () => {
	await writeFile(join(leases, "source-id.lock"), "");
	mocks.run.mockImplementation((_command, _args, _options, callback) => callback(null, "p93412\n", ""));
	expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
	expect(mocks.run).toHaveBeenCalledTimes(1);
});

it("reports the external lease holder even when an app host resumed the same session id", async () => {
	mocks.hosts = [{ pid: 1234, sessionId: "source-id", phase: "live" }];
	await writeFile(join(leases, "source-id.lock"), "");
	mocks.run.mockImplementation((_command, _args, _options, callback) => callback(null, "p93412\n", ""));
	expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
	expect(mocks.run).toHaveBeenCalledTimes(1);
});

it("excludes this app only when its PID is the observed lease holder", async () => {
	mocks.hosts = [{ pid: 1234, sessionId: "source-id", phase: "live" }];
	await writeFile(join(leases, "source-id.lock"), "");
	mocks.run.mockImplementation((_command, _args, _options, callback) => callback(null, "p1234\n", ""));
	expect((await sessionOwnership([file])).get(file)).toBe("free");
});

it("falls back to writable descriptors when reading the lease fails", async () => {
	await writeFile(join(leases, "source-id.lock"), "");
	mocks.run.mockImplementation((command, args, _options, callback) => {
		if (command === "/system-tools/ps") callback(null, "", "");
		else if (args.includes("pan")) callback(null, `p93412\nau\nn${file}\n`, "");
		else callback(Object.assign(new Error("unavailable"), { code: 2 }), "", "cannot inspect lease");
	});
	expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
	expect(mocks.run.mock.calls.some(call => call[0] === "/system-tools/ps")).toBe(true);
});

it("keeps failed legacy observations unknown", async () => {
	await writeFile(file, "damaged header\n");
	mocks.run.mockImplementation((_command, _args, _options, callback) => callback(Object.assign(new Error("unavailable"), { code: 2 }), "", ""));
	expect((await sessionOwnership([file])).get(file)).toBe("unknown");
});

it("falls back when the Darwin lease directory is accessible to other users", async () => {
	mocks.leaseMode = 0o777;
	await writeFile(join(leases, "source-id.lock"), "");
	mocks.run.mockImplementation((command, _args, _options, callback) => {
		if (command === "/system-tools/ps") callback(null, "", "");
		else callback(null, `p93412\nau\nn${file}\n`, "");
	});
	expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
	expect(mocks.run.mock.calls.map(call => call[0])).toEqual(["/system-tools/ps", "/system-tools/lsof"]);
	expect(mocks.run.mock.calls[1]?.[1]).toContain("pan");
});

it("reads Linux abstract socket names without treating a persistent sidecar as held", async () => {
	Object.defineProperty(process, "platform", { value: "linux" });
	mocks.sockets = `Num RefCount Protocol Flags Type St Inode Path\n000: 2 0 0 0002 01 42 @${leaseMemoryName(join(leases, "source-id.lock"))}\n`;
	expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
	expect(mocks.run).not.toHaveBeenCalled();
});

it("detects omp 19.0.1+ Linux sidecar file locks when no legacy abstract socket exists", async () => {
	Object.defineProperty(process, "platform", { value: "linux" });
	mocks.sockets = "Num RefCount Protocol Flags Type St Inode Path\n";
	await writeFile(join(leases, "source-id.lock"), "");
	mocks.run.mockImplementation((_command, _args, _options, callback) => callback(null, "p93412\n", ""));
	expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
	expect(mocks.run.mock.calls.map(call => call[0])).toEqual(["/system-tools/lsof"]);
});

it("treats an unheld Linux sidecar lock file as free", async () => {
	Object.defineProperty(process, "platform", { value: "linux" });
	mocks.sockets = "Num RefCount Protocol Flags Type St Inode Path\n";
	await writeFile(join(leases, "source-id.lock"), "");
	expect((await sessionOwnership([file])).get(file)).toBe("free");
});

it("still detects an active Linux sidecar holder when /proc/net/unix is unreadable", async () => {
	Object.defineProperty(process, "platform", { value: "linux" });
	mocks.sockets = new Error("EACCES");
	await writeFile(join(leases, "source-id.lock"), "");
	mocks.run.mockImplementation((_command, _args, _options, callback) => callback(null, "p93412\n", ""));
	expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
});

it("observes the Windows global mutex without creating or waiting on it", async () => {
	Object.defineProperty(process, "platform", { value: "win32" });
	mocks.run.mockImplementation((_command, _args, _options, callback) => callback(null, "held\r\n", ""));
	expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
	const script = mocks.run.mock.calls[0]?.[1].at(-1);
	expect(script).toContain(`Global\\${leaseMemoryName(join(leases, "source-id.lock"))}`);
	expect(script).toContain("OpenExisting");
	expect(script).not.toContain("WaitOne");
	expect(mocks.run.mock.calls[0]?.[2]).toMatchObject({ timeout: 5000, windowsHide: true });
});

it.each([
	{ code: 2, stdout: "", stderr: "PowerShell unavailable" },
	{ code: 1, stdout: "", stderr: "Access denied" },
	{ code: 0, stdout: "unexpected response", stderr: "" },
])("keeps unreadable Windows leases unknown: $stderr$stdout", async ({ code, stdout, stderr }) => {
	Object.defineProperty(process, "platform", { value: "win32" });
	mocks.run.mockImplementation((_command, _args, _options, callback) =>
		callback(code ? Object.assign(new Error(stderr), { code }) : null, stdout, stderr));
	expect((await sessionOwnership([file])).get(file)).toBe("unknown");
});

it("batches five macOS sidecar checks into a single lsof -w -F pn invocation", async () => {
	Object.defineProperty(process, "platform", { value: "darwin" });
	mocks.hosts = [{ pid: 1234, sessionId: "s-own", phase: "live" }];
	const ids = ["s-ext-1", "s-free-2", "s-own", "s-ext-4", "s-missing-5"];
	const files = await Promise.all(ids.map(async id => {
		const f = join(root, `${id}.jsonl`);
		await writeFile(f, `${JSON.stringify({ type: "session", id })}\n`);
		if (id !== "s-missing-5") await writeFile(join(leases, `${id}.lock`), "");
		return f;
	}));
	mocks.run.mockImplementation((_command, _args, _options, callback) => {
		callback(
			null,
			`p93412\nn${join(leases, "s-ext-1.lock")}\np1234\nn${join(leases, "s-own.lock")}\np93413\nn${join(leases, "s-ext-4.lock")}\n`,
			"",
		);
	});
	const result = await sessionOwnership(files);
	expect(mocks.run).toHaveBeenCalledTimes(1);
	expect(mocks.run.mock.calls[0]?.[0]).toBe("/system-tools/lsof");
	expect(mocks.run.mock.calls[0]?.[1]).toContain("pn");
	expect(result.get(files[0]!)).toBe("elsewhere");
	expect(result.get(files[1]!)).toBe("free");
	expect(result.get(files[2]!)).toBe("free");
	expect(result.get(files[3]!)).toBe("elsewhere");
	expect(result.get(files[4]!)).toBe("free");
});

it("batches five Linux ownership checks into one /proc/net/unix read and at most one lsof call", async () => {
	Object.defineProperty(process, "platform", { value: "linux" });
	const ids = ["l-sock-1", "l-sidecar-2", "l-free-3", "l-sidecar-4", "l-free-5"];
	const files = await Promise.all(ids.map(async id => {
		const f = join(root, `${id}.jsonl`);
		await writeFile(f, `${JSON.stringify({ type: "session", id })}\n`);
		await writeFile(join(leases, `${id}.lock`), "");
		return f;
	}));
	mocks.sockets = `Num RefCount Protocol Flags Type St Inode Path\n000: 2 0 0 0002 01 42 @${leaseMemoryName(join(leases, "l-sock-1.lock"))}\n`;
	mocks.run.mockImplementation((_command, _args, _options, callback) => {
		callback(null, `p88001\nn${join(leases, "l-sidecar-2.lock")}\np88002\nn${join(leases, "l-sidecar-4.lock")}\n`, "");
	});
	const result = await sessionOwnership(files);
	expect(mocks.run).toHaveBeenCalledTimes(1);
	expect(mocks.run.mock.calls[0]?.[0]).toBe("/system-tools/lsof");
	expect(result.get(files[0]!)).toBe("elsewhere");
	expect(result.get(files[1]!)).toBe("elsewhere");
	expect(result.get(files[2]!)).toBe("free");
	expect(result.get(files[3]!)).toBe("elsewhere");
	expect(result.get(files[4]!)).toBe("free");
});

it("batches five Windows mutex checks into a single powershell.exe invocation", async () => {
	Object.defineProperty(process, "platform", { value: "win32" });
	const ids = ["w-1", "w-2", "w-3", "w-4", "w-5"];
	const files = await Promise.all(ids.map(async id => {
		const f = join(root, `${id}.jsonl`);
		await writeFile(f, `${JSON.stringify({ type: "session", id })}\n`);
		return f;
	}));
	mocks.run.mockImplementation((_command, _args, _options, callback) => {
		callback(null, "held\r\nfree\r\nheld\r\nfree\r\nfree\r\n", "");
	});
	const result = await sessionOwnership(files);
	expect(mocks.run).toHaveBeenCalledTimes(1);
	const script = mocks.run.mock.calls[0]?.[1].at(-1) as string;
	for (const id of ids) expect(script).toContain(`Global\\${leaseMemoryName(join(leases, `${id}.lock`))}`);
	expect(script).toContain("OpenExisting");
	expect(script).not.toContain("WaitOne");
	expect(mocks.run.mock.calls[0]?.[2]).toMatchObject({ timeout: 5000, windowsHide: true });
	expect(files.map(f => result.get(f))).toEqual(["elsewhere", "free", "elsewhere", "free", "free"]);
});

describe("omp 19.5 brokered leases", () => {
	/** Answer `omp session lease` with `lease`, `powershell.exe` with `mutex`, and `lsof` with `lsof`. */
	const answer = (lease: { code?: number; stdout: string }, lsof = "", mutex = "free\r\n") =>
		mocks.run.mockImplementation((command: string, args: string[], _options, callback) => {
			if (args[0] === "session") return callback(lease.code ? Object.assign(new Error("failed"), { code: lease.code }) : null, lease.stdout, "");
			if (command.endsWith("powershell.exe")) return callback(null, mutex, "");
			return callback(null, command.endsWith("lsof") ? lsof : "", "");
		});
	const leaseCalls = () => mocks.run.mock.calls.filter(call => call[1]?.[0] === "session");

	beforeEach(() => {
		mocks.omp = { found: true, path: join(root, "omp"), version: "19.5.1" };
	});

	it("asks omp's broker without taking the lease and reports a held session as elsewhere", async () => {
		answer({ stdout: `${JSON.stringify({ held: ["source-id"], unknown: [] })}\n` });
		expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
		expect(leaseCalls().map(call => call[1])).toEqual([["session", "lease", "--json", "--", "source-id"]]);
	});

	it("treats a broker lease as this app's own when a live app host writes the same file", async () => {
		mocks.hosts = [{ pid: 1234, sessionId: "source-id", phase: "live", sessionFile: file }];
		answer({ stdout: JSON.stringify({ held: ["source-id"], unknown: [] }) });
		expect((await sessionOwnership([file])).get(file)).toBe("free");
	});

	it("matches a live app host's sessionFile case-insensitively on Windows", async () => {
		Object.defineProperty(process, "platform", { value: "win32" });
		mocks.hosts = [{ pid: 1234, sessionId: "source-id", phase: "live", sessionFile: file.toUpperCase() }];
		answer({ stdout: JSON.stringify({ held: ["source-id"], unknown: [] }) });
		expect((await sessionOwnership([file])).get(file)).toBe("free");
	});

	it("reports a broker lease as elsewhere when an app host resumed the id into another file", async () => {
		mocks.hosts = [{ pid: 1234, sessionId: "source-id", phase: "live", sessionFile: join(root, "sibling.jsonl") }];
		answer({ stdout: JSON.stringify({ held: ["source-id"], unknown: [] }) });
		expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
	});

	it("still reads the OS lease of an older omp when the broker reports the id free", async () => {
		await writeFile(join(leases, "source-id.lock"), "");
		answer({ stdout: JSON.stringify({ held: [], unknown: [] }) }, "p93412\n");
		expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
	});

	it("reports a free id with no OS lease as free", async () => {
		answer({ stdout: JSON.stringify({ held: [], unknown: [] }) });
		expect((await sessionOwnership([file])).get(file)).toBe("free");
	});

	it("uses the conservative fallback for ids the broker could not check", async () => {
		answer({ stdout: JSON.stringify({ held: [], unknown: ["source-id"] }) });
		const ownership = (await sessionOwnership([file])).get(file);
		expect(mocks.run.mock.calls.some(call => String(call[0]).endsWith("ps"))).toBe(true);
		expect(ownership).not.toBe("elsewhere");
	});

	it("keeps the OS lease checks when omp's broker does not answer", async () => {
		await writeFile(join(leases, "source-id.lock"), "");
		answer({ code: 1, stdout: "" }, "p93412\n");
		expect((await sessionOwnership([file])).get(file)).toBe("elsewhere");
	});

	it("falls back instead of reporting free when omp 19.5's broker fails with no OS lock on POSIX", async () => {
		answer({ code: 1, stdout: "" });
		await sessionOwnership([file]);
		expect(mocks.run.mock.calls.some(call => String(call[0]).endsWith("ps"))).toBe(true);
	});

	it("reports unknown when omp 19.5's broker fails with no Windows mutex held", async () => {
		Object.defineProperty(process, "platform", { value: "win32" });
		answer({ code: 1, stdout: "" });
		expect((await sessionOwnership([file])).get(file)).toBe("unknown");
	});

	it("does not ask omp before 19.5.0", async () => {
		mocks.omp = { found: true, path: join(root, "omp"), version: "19.4.11" };
		answer({ stdout: JSON.stringify({ held: ["source-id"], unknown: [] }) });
		expect((await sessionOwnership([file])).get(file)).toBe("free");
		expect(leaseCalls()).toEqual([]);
	});
});

// Explicit opt-in fixture: the binary and source are created outside the owner's omp directory.
describe.skipIf(!process.env.VOMP_OWNERSHIP_FIXTURE_FILE)("omp 18.14 fixture lease", () => {
	it("observes the live isolated process lease through the production ownership checker", async () => {
		mocks.env = { ...process.env, PI_TEST_SESSION_OWNERS_DIR: process.env.VOMP_OWNERSHIP_FIXTURE_LEASES };
		mocks.actualExecutableSearch = true;
		const actual = await vi.importActual<typeof ChildProcessModule>("node:child_process");
		mocks.run.mockImplementation((...args: Parameters<typeof ChildProcessModule.execFile>) => actual.execFile(...args));
		expect((await sessionOwnership([process.env.VOMP_OWNERSHIP_FIXTURE_FILE!])).get(process.env.VOMP_OWNERSHIP_FIXTURE_FILE!)).toBe(process.env.VOMP_OWNERSHIP_FIXTURE_EXPECTED ?? "elsewhere");
	});
});
