import { describe, expect, it, vi } from "vitest";
import type { OmpRunner } from "../plugins/stream";
import { SkillService } from "./service";

describe("SkillService list cache (A-27)", () => {
	it("reuses the 15s listing cache across repeated calls and invalidates on setEnabled", async () => {
		const calls: string[][] = [];
		const runner: OmpRunner = {
			env: async () => ({ HOME: "/tmp/home" }),
			stream: async () => ({ code: 0, stdout: "", stderr: "" }),
			run: async argv => {
				calls.push(argv);
				if (argv[0] === "config") {
					return {
						code: 0,
						stdout: JSON.stringify({
							"skills.enabled": { value: true },
							"skills.enableSkillCommands": { value: true },
							"skills.customDirectories": { value: [] },
							"skills.disabled": { value: [] },
							disabledExtensions: { value: [] },
						}),
						stderr: "",
					};
				}
				return { code: 0, stdout: JSON.stringify({ skills: [], warnings: [] }), stderr: "" };
			},
		};

		const service = new SkillService(runner, () => {}, async () => {});
		await service.list("/tmp/project-a");
		const initialCalls = calls.length;
		expect(initialCalls).toBeGreaterThan(0);

		await service.list("/tmp/project-a");
		await service.list("/tmp/project-a");
		expect(calls.length).toBe(initialCalls);

		await service.setEnabled("alpha", false);
		calls.length = 0;
		await service.list("/tmp/project-a");
		expect(calls.length).toBe(initialCalls);
	});
});
