// @vitest-environment happy-dom
import type { MemoryEntry, MemoryScope, MemoryStatus, MentalModel } from "@shared/contracts/memory";
import { act, createElement, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";
import type * as UiModule from "@/ui";

const hoisted = vi.hoisted(() => ({
	invoke: vi.fn(),
}));

vi.mock("motion/react", () => {
	const tag = (name: string) =>
		({ children, initial, animate, exit, transition, layout, layoutId, layoutDependency, variants, ...props }: PropsWithChildren<Record<string, unknown>>) =>
			createElement(name, props, children);
	return {
		AnimatePresence: ({ children }: PropsWithChildren) => children,
		MotionConfig: ({ children }: PropsWithChildren) => children,
		motion: { div: tag("div"), li: tag("li"), span: tag("span"), ul: tag("ul") },
		useReducedMotionConfig: () => true,
	};
});

vi.mock("@/ui", async importOriginal => {
	const actual = await importOriginal<typeof UiModule>();
	return { ...actual, useMotionReduced: () => true };
});

import { MemorySection } from "./MemorySection";

const statusFixture: MemoryStatus = {
	backend: "mnemopi",
	enabled: true,
	memoriesDir: "/tmp/memories",
	location: "/tmp/memories/mnemopi/mnemopi.db",
	locationKind: "sqlite",
	autolearn: true,
	mnemopi: {
		dbPath: "/tmp/memories/mnemopi/mnemopi.db",
		bank: null,
		scoping: "global",
	},
	hindsight: {
		apiUrl: "",
		bankId: null,
		scoping: "global",
	},
};

const scopeFixture: MemoryScope = {
	id: "scope-1",
	backend: "mnemopi",
	active: true,
	name: "project",
	cwd: "/tmp/project",
	global: false,
	path: "/tmp/memories/mnemopi/mnemopi.db",
	exists: true,
	entryCount: 1,
	updatedAt: 1_700_000_000_000,
};

const entryFixture: MemoryEntry = {
	id: "entry-1",
	scopeId: "scope-1",
	backend: "mnemopi",
	kind: "fact",
	title: "Memory clamp check",
	preview: "Uses responsive clamp width.",
	length: 27,
	createdAt: 1_700_000_000_000,
	updatedAt: 1_700_000_000_000,
	tags: [],
	deletable: true,
	path: "/tmp/memories/mnemopi/mnemopi.db",
	text: "Uses responsive clamp width.",
	metadata: {},
};

const mentalModelFixture: MentalModel = {
	id: "model-1",
	name: "layout",
	title: "Layout model",
	summary: "Checks responsive width on mental model rows.",
	content: "Clamp width 192px to 280px.",
	scopeId: "scope-1",
	scopeName: "project",
	updatedAt: 1_700_000_000_000,
	revision: 1,
};

let container: HTMLDivElement;
let root: Root;

async function flushUi(): Promise<void> {
	for (let step = 0; step < 6; step++) {
		await act(async () => {
			await Promise.resolve();
			await new Promise(resolve => setTimeout(resolve, 0));
		});
	}
}

beforeAll(async () => {
	await i18n.loadNamespaces(["context"]);
});

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	hoisted.invoke.mockReset();
	hoisted.invoke.mockImplementation(async (channel: string) => {
		if (channel === "memory:status") return statusFixture;
		if (channel === "memory:scopes") return [scopeFixture];
		if (channel === "memory:forProject") return [scopeFixture];
		if (channel === "memory:list") return { entries: [entryFixture], total: 1 };
		if (channel === "memory:read") return entryFixture;
		if (channel === "memory:mentalModels") return [mentalModelFixture];
		return undefined;
	});
	window.vomp = { platform: "darwin", invoke: hoisted.invoke, on: () => () => {} } as unknown as typeof window.vomp;
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
});

describe("MemorySection responsive list width", () => {
	it("uses w-[clamp(192px,38%,280px)] for both Memories and Mental models lists", async () => {
		await act(async () => {
			root.render(
				createElement(MemorySection, {
					projectPath: "/tmp/project",
					scope: "global",
					setScope: () => {},
					props: { tab: "entries" },
				}),
			);
		});
		await flushUi();

		const entriesList = container.querySelector<HTMLUListElement>("ul");
		expect(entriesList).not.toBeNull();
		expect(entriesList?.classList.contains("w-[clamp(192px,38%,280px)]")).toBe(true);
		expect(entriesList?.classList.contains("w-70")).toBe(false);

		await act(async () => {
			root.render(
				createElement(MemorySection, {
					projectPath: "/tmp/project",
					scope: "global",
					setScope: () => {},
					props: { tab: "mental-models" },
				}),
			);
		});
		await flushUi();

		const modelsList = container.querySelector<HTMLUListElement>("ul");
		expect(modelsList).not.toBeNull();
		expect(modelsList?.classList.contains("w-[clamp(192px,38%,280px)]")).toBe(true);
		expect(modelsList?.classList.contains("w-70")).toBe(false);
	});
});
