import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ANIMATION_CANCEL_GUARD = Symbol.for("vomp.animationCancelGuarded");

type GuardedCancel = (() => void) & { [ANIMATION_CANCEL_GUARD]?: boolean };

if (typeof Animation !== "undefined" && Animation.prototype) {
	const proto = Animation.prototype;
	const currentCancel = proto.cancel as GuardedCancel | undefined;
	if (typeof currentCancel === "function" && !currentCancel[ANIMATION_CANCEL_GUARD]) {
		const guarded: GuardedCancel = function (this: Animation) {
			this.finished?.catch(() => {});
			currentCancel.call(this);
		};
		guarded[ANIMATION_CANCEL_GUARD] = true;
		proto.cancel = guarded;
	}
}

export interface MountedDom {
	container: HTMLDivElement;
	root: Root;
	unmount: () => Promise<void>;
}

/** Mount a scratch DOM root into document.body with act-aware teardown. */
export function mountDom(): MountedDom {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	return {
		container,
		root,
		async unmount() {
			await act(async () => {
				root.unmount();
			});
			container.remove();
		},
	};
}
