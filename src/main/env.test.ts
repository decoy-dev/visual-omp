import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	execs: [] as Array<{ file: string; args: string[] }>,
	responder: null as ((file: string, args: string[], cb: (error: Error | null, stdout: string) => void) => void) | null,
}));

vi.mock("node:child_process", () => ({
	execFile: (
		file: string,
		args: string[],
		_options: unknown,
		cb: (error: Error | null, stdout: string) => void,
	) => {
		fake.execs.push({ file, args });
		fake.responder?.(file, args, cb);
	},
}));

vi.mock("./services/executable", () => ({
	resolveExecutable: async (target: string) => target,
}));

beforeEach(() => {
	vi.resetModules();
	vi.unstubAllGlobals();
	fake.execs.length = 0;
	fake.responder = null;
});

afterEach(() => {
	vi.unstubAllGlobals();
});

function stubPlatform(platform: NodeJS.Platform): void {
	vi.stubGlobal(
		"process",
		new Proxy(process, {
			get: (target, key) => (key === "platform" ? platform : Reflect.get(target, key)),
		}),
	);
}

describe("userEnv NUL capture and fallback retry", () => {
	it("uses /usr/bin/env -0 on Linux and preserves multiline env values", async () => {
		stubPlatform("linux");
		const multilineKey = "-----BEGIN KEY-----\nline1=a\nline2\n-----END KEY-----";
		fake.responder = (_file, _args, cb) => {
			cb(
				null,
				`__VISUAL_OMP_ENV__PATH=/custom/bin\0PRIVATE_PEM=${multilineKey}\0EQUALS_VAL=a=b=c\0__VISUAL_OMP_ENV__`,
			);
		};

		const { userEnv } = await import("./env");
		const env = await userEnv();

		expect(fake.execs).toHaveLength(1);
		expect(fake.execs[0]!.args[0]).toBe("-ilc");
		expect(fake.execs[0]!.args[1]).toContain("/usr/bin/env -0");
		expect(env.PRIVATE_PEM).toBe(multilineKey);
		expect(env.EQUALS_VAL).toBe("a=b=c");
		expect(env.PATH).toContain("/custom/bin");
	});

	it("uses perl with awk %c fallback (never backslash-0) on macOS", async () => {
		stubPlatform("darwin");
		const multiline = "secret\nsecond line";
		fake.responder = (_file, _args, cb) => {
			cb(null, `__VISUAL_OMP_ENV__ZSH_SECRET=${multiline}\0__VISUAL_OMP_ENV__`);
		};

		const { userEnv } = await import("./env");
		const env = await userEnv();

		expect(fake.execs).toHaveLength(1);
		const command = fake.execs[0]!.args[1]!;
		expect(command).toContain("/usr/bin/perl -e 'print \"$_=$ENV{$_}\\0\" for keys %ENV'");
		expect(command).toContain("/usr/bin/awk 'BEGIN { for (k in ENVIRON) printf \"%s=%s%c\", k, ENVIRON[k], 0 }'");
		expect(env.ZSH_SECRET).toBe(multiline);
	});

	it("caches normal loads once and retries after a timeout fallback when requested", async () => {
		stubPlatform("linux");
		let attempt = 0;
		fake.responder = (_file, _args, cb) => {
			attempt++;
			if (attempt === 1) cb(new Error("timed out"), "");
			else cb(null, "__VISUAL_OMP_ENV__RECOVERED_VAR=yes\0__VISUAL_OMP_ENV__");
		};

		const { userEnv } = await import("./env");
		const first = await userEnv();
		expect(first.RECOVERED_VAR).toBeUndefined();

		// Normal callers reuse the cached fallback without spawning again.
		await userEnv();
		expect(fake.execs).toHaveLength(1);

		// Explicit refresh retries after a previous timeout fallback.
		const retried = await userEnv({ retryIfFallback: true });
		expect(fake.execs).toHaveLength(2);
		expect(retried.RECOVERED_VAR).toBe("yes");

		// Subsequent retryIfFallback calls do not re-run once capture succeeded.
		await userEnv({ retryIfFallback: true });
		expect(fake.execs).toHaveLength(2);
	});
});
