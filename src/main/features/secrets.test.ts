import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseSecretListOutput, register } from "./secrets";

const fake = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
	runOmp: vi.fn(),
	ompStatus: vi.fn(),
}));

vi.mock("../ipc", () => ({
	handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => fake.handlers.set(channel, handler),
}));
vi.mock("../omp/cli", () => ({
	runOmp: (...args: unknown[]) => fake.runOmp(...args),
}));
vi.mock("../omp/locate", () => ({
	ompStatus: () => fake.ompStatus(),
}));

register();
const callList = (cwd?: string) => fake.handlers.get("secrets:list")!(cwd);

beforeEach(() => {
	vi.clearAllMocks();
	fake.ompStatus.mockResolvedValue({ version: "19.4.11" });
	fake.runOmp.mockResolvedValue({ code: 0, stdout: "[]", stderr: "" });
});

describe("parseSecretListOutput", () => {
	it("parses JSON entries and strictly drops any raw value field", () => {
		const canary = "sk-live-canary-987654321";
		const result = parseSecretListOutput(
			JSON.stringify([
				{ id: 1, name: "PROD_ANTHROPIC_KEY", handle: "PROD_ANTHROPIC_KEY", masked: "••••4321", value: canary, scope: "global" },
				{ id: 2, key: "DEPLOY_TOKEN", value: canary, scope: "project" },
			]),
		);
		expect(result).toEqual([
			{ id: 1, name: "PROD_ANTHROPIC_KEY", handle: "PROD_ANTHROPIC_KEY", masked: "••••4321", scope: "global" },
			{ id: 2, name: "DEPLOY_TOKEN", handle: "DEPLOY_TOKEN", masked: "••••••", scope: "project" },
		]);
		expect(JSON.stringify(result)).not.toContain(canary);
	});

	it("parses wrapper objects and plain-text CLI lines while skipping empty headers", () => {
		expect(
			parseSecretListOutput(
				JSON.stringify({
					secrets: [{ name: "OPENAI_API_KEY", masked: "••••8a1b", value: "secret-should-drop" }],
				}),
			),
		).toEqual([{ name: "OPENAI_API_KEY", handle: "OPENAI_API_KEY", masked: "••••8a1b" }]);

		expect(parseSecretListOutput("No secrets saved.\n")).toEqual([]);
		expect(parseSecretListOutput("STRIPE_KEY (project) ••••99ef\nGH_TOKEN\n")).toEqual([
			{ name: "STRIPE_KEY", handle: "STRIPE_KEY", masked: "••••99ef", scope: "project" },
			{ name: "GH_TOKEN", handle: "GH_TOKEN", masked: "••••••" },
		]);
	});
});

describe("secrets:list handler", () => {
	it("returns [] without running omp when version is below 19.4.2", async () => {
		fake.ompStatus.mockResolvedValue({ version: "19.4.1" });
		await expect(callList("/project")).resolves.toEqual([]);
		expect(fake.runOmp).not.toHaveBeenCalled();
	});

	it("queries omp secrets list --json on 19.4.2+ and strips raw secret values", async () => {
		fake.ompStatus.mockResolvedValue({ version: "19.4.2" });
		fake.runOmp.mockResolvedValue({
			code: 0,
			stdout: JSON.stringify([{ id: 9, name: "ANTHROPIC_API_KEY", masked: "••••2c1a", value: "sk-canary-raw", scope: "global" }]),
			stderr: "",
		});
		const entries = await callList("/project");
		expect(fake.runOmp).toHaveBeenCalledWith(["secrets", "list", "--json"], { cwd: "/project", timeoutMs: 10_000 });
		expect(entries).toEqual([{ id: 9, name: "ANTHROPIC_API_KEY", handle: "ANTHROPIC_API_KEY", masked: "••••2c1a", scope: "global" }]);
		expect(JSON.stringify(entries)).not.toContain("sk-canary-raw");
	});
});
