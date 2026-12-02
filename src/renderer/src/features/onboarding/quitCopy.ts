/**
 * Which `onboarding:quit.*` strings the quit and close warnings show (DESIGN §8.4). They state the work recorded when
 * the user chose to quit or close (omp's reply, helpers at work, or both, in one message), since that work may end
 * while the dialog is open; the quit list's rows show each chat as it is now.
 */
import type { BulkCloseScope } from "../../registry/guards";
import type { ChatWork } from "../../state/chatWork";

/** An i18n key with the count its plural forms take, when it has them. */
export interface CopyKey {
	key: string;
	count?: number;
	values?: Record<string, unknown>;
}

/** A title, and a body made of sentences joined by spaces. */
export interface WarningCopy {
	title: CopyKey;
	body: CopyKey[];
}

/** The warning for closing one chat, from the work recorded when the user chose to close it. */
export function closeCopy(work: ChatWork): WarningCopy {
	const scheduled = work.scheduled ?? 0;
	if (!work.replying && work.helpers === 0 && scheduled > 0) {
		return { title: { key: "quit.tabScheduledTitle", count: scheduled }, body: [{ key: "quit.tabScheduledBody", count: scheduled }] };
	}
	const extra: CopyKey[] = scheduled > 0 ? [{ key: "quit.tabScheduledAlso", count: scheduled }] : [];
	if (work.helpers === 0) return { title: { key: "quit.tabReplyTitle" }, body: [{ key: "quit.tabReplyBody" }, ...extra] };
	if (!work.replying) return { title: { key: "quit.tabHelpersTitle" }, body: [{ key: "quit.tabHelpersBody", count: work.helpers }, ...extra] };
	return { title: { key: "quit.tabBothTitle" }, body: [{ key: "quit.tabBothBody", count: work.helpers }, ...extra] };
}

/**
 * The warning for quitting, from the work recorded when the user chose to quit: chats where omp was replying, helpers
 * working, scheduled prompts waiting, and chats whose state could not be checked in time.
 */
export function quitCopy(work: readonly ChatWork[], unchecked: number): WarningCopy {
	const replies = work.filter(chat => chat.replying).length;
	const helpers = work.reduce((total, chat) => total + chat.helpers, 0);
	const scheduled = work.reduce((total, chat) => total + (chat.scheduled ?? 0), 0);
	const body: CopyKey[] = [];
	if (replies > 0) body.push({ key: "quit.bodyReplies", count: replies });
	if (helpers > 0) body.push({ key: replies > 0 ? "quit.bodyHelpersToo" : "quit.bodyHelpers", count: helpers });
	if (scheduled > 0) body.push({ key: replies > 0 || helpers > 0 ? "quit.bodyScheduledToo" : "quit.bodyScheduled", count: scheduled });
	if (unchecked > 0) body.push({ key: "quit.bodyUnchecked", count: unchecked });
	body.push({ key: "quit.bodyEnd" });
	const titleKey = replies === 0 && helpers === 0 && scheduled > 0
		? "quit.titleScheduled"
		: work.length > 0 ? "quit.title" : "quit.titleUnchecked";
	return { title: { key: titleKey, ...(titleKey === "quit.titleScheduled" ? { count: scheduled } : {}) }, body };
}

/**
 * A bulk close keeps quit's work findings, with copy naming its scope (every chat, the selected chats, or only the
 * idle ones) and the reopen limit. `count` is the number of chats the title or idle body names; `offerIdle` adds the
 * sentence that points to the Close idle chats choice.
 */
export function bulkCopy(scope: BulkCloseScope, work: readonly ChatWork[], unchecked: number, count: number, offerIdle: boolean): WarningCopy {
	if (scope === "idle") {
		return { title: { key: "quit.idleTitle" }, body: [{ key: "quit.idleCount", count }, { key: "quit.idleExplain" }, { key: "quit.idleBody" }] };
	}
	const all = scope === "all";
	const replies = work.filter(chat => chat.replying).length;
	const helpers = work.reduce((total, chat) => total + chat.helpers, 0);
	const scheduled = work.reduce((total, chat) => total + (chat.scheduled ?? 0), 0);
	const body: CopyKey[] = [];
	if (replies > 0) body.push({ key: all ? "quit.allReplies" : "quit.selectedReplies", count: replies });
	if (helpers > 0) body.push({ key: all ? "quit.allHelpers" : "quit.selectedHelpers", count: helpers });
	if (scheduled > 0) body.push({ key: all ? "quit.allScheduled" : "quit.selectedScheduled", count: scheduled });
	if (unchecked > 0) body.push({ key: "quit.bodyUnchecked", count: unchecked });
	body.push({ key: "quit.allBody" });
	if (offerIdle) body.push({ key: "quit.idleOffer" });
	return { title: all ? { key: "quit.allTitle" } : { key: "quit.selectedTitle", count }, body };
}

/** What one chat in the quit list is doing now; its work may have ended while the dialog was open. */
export function rowCopy(work: ChatWork | null): CopyKey {
	if (!work) return { key: "quit.noWork" };
	const scheduled = work.scheduled ?? 0;
	if (!work.replying && work.helpers === 0 && scheduled > 0) return { key: "quit.rowScheduled", count: scheduled };
	if (work.helpers === 0) return scheduled > 0 ? { key: "quit.rowWorkingScheduled", count: scheduled } : { key: "quit.working" };
	if (scheduled > 0) {
		return {
			key: work.replying ? "quit.rowBothScheduled" : "quit.rowHelpersScheduled",
			count: work.helpers,
			values: { scheduled },
		};
	}
	return { key: work.replying ? "quit.rowBoth" : "quit.rowHelpers", count: work.helpers };
}
