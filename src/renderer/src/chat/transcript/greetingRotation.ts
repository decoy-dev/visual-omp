import type { CustomGreeting } from "@shared/ipc";

const MAX_ASSIGNED_TABS = 200;

const assignedByTab = new Map<string, CustomGreeting>();
let deck: string[] = [];
let lastPickedKey: string | null = null;

function greetingKey(greeting: CustomGreeting): string {
	return greeting.id ? `id:${greeting.id}` : `txt:${greeting.headline ?? ""}\0${greeting.subtitle ?? ""}`;
}

function shuffledKeys(keys: readonly string[], random: () => number): string[] {
	const copy = [...keys];
	for (let i = copy.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		const tmp = copy[i]!;
		copy[i] = copy[j]!;
		copy[j] = tmp;
	}
	if (copy.length > 1 && lastPickedKey !== null && copy[0] === lastPickedKey) {
		const swap = copy[1]!;
		copy[1] = copy[0]!;
		copy[0] = swap;
	}
	return copy;
}

/**
 * Pick one greeting for a chat tab from the available list, rotating per new chat without
 * repeating back-to-back while keeping an open tab's assigned greeting stable across focus refreshes.
 */
export function pickGreetingForTab(
	tabId: string,
	greetings: readonly CustomGreeting[],
	random: () => number = Math.random,
): CustomGreeting | null {
	if (greetings.length === 0) {
		assignedByTab.delete(tabId);
		return null;
	}
	const byKey = new Map<string, CustomGreeting>();
	for (const item of greetings) {
		const key = greetingKey(item);
		if (!byKey.has(key)) byKey.set(key, item);
	}
	const existing = assignedByTab.get(tabId);
	if (existing) {
		const existingKey = greetingKey(existing);
		const matched = byKey.get(existingKey);
		if (matched) {
			assignedByTab.set(tabId, matched);
			return matched;
		}
		assignedByTab.delete(tabId);
	}

	const validKeys = [...byKey.keys()];
	deck = deck.filter(key => byKey.has(key));
	if (deck.length === 0) {
		deck = shuffledKeys(validKeys, random);
	}
	const nextKey = deck.shift()!;
	const chosen = byKey.get(nextKey) ?? greetings[0]!;
	lastPickedKey = nextKey;

	if (assignedByTab.size >= MAX_ASSIGNED_TABS) {
		const oldest = assignedByTab.keys().next().value;
		if (oldest !== undefined) assignedByTab.delete(oldest);
	}
	assignedByTab.set(tabId, chosen);
	return chosen;
}

/** Reset rotation state between unit tests. */
export function resetGreetingRotationForTests(): void {
	assignedByTab.clear();
	deck = [];
	lastPickedKey = null;
}
