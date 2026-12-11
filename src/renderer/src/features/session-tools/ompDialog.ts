/**
 * Shared dialog presentation models projected from omp's TSP hook nodes (`ompDialogTsp.ts`).
 */

export interface OmpDialogOption {
	label: string;
	description: string | null;
}

interface DialogBase {
	/** Dialog title line. */
	title: string;
	/** Further title lines (e.g. a confirm's message), with blank lines kept as "". */
	detail: string[];
	/** Key hint that cancels the dialog. */
	cancelKey: string;
}

export interface OmpSelectDialog extends DialogBase {
	kind: "select";
	options: OmpDialogOption[];
	selected: number;
	help: string | null;
	hidden: number;
	query: string | null;
	/** omp's yes/no confirm (`showHookConfirm`). */
	confirm: boolean;
}

export interface OmpTextDialog extends DialogBase {
	/** `input`: one line (HookInput). `editor`: multi-line (HookEditor). */
	kind: "input" | "editor";
	value: string;
	submitKey: string;
}

export type OmpDialog = OmpSelectDialog | OmpTextDialog;
