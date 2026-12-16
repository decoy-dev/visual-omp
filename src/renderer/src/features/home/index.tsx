/** Home feature: the screen the app opens on and the title bar's Home button shows (DESIGN §4.24). */
import type { ReactNode } from "react";
import { LoadFailed, type LoadFailureProps, lazyView } from "@/registry/lazy";
import { screens } from "@/registry/slots";

function HomeLoading(): ReactNode {
	return <div aria-busy className="min-h-0 flex-1 bg-bg" />;
}

function HomeFailed({ retry }: LoadFailureProps): ReactNode {
	return (
		<div className="min-h-0 flex-1 overflow-y-auto bg-bg">
			<div className="mx-auto w-full max-w-230 px-page pb-16 pt-page">
				<LoadFailed retry={retry} />
			</div>
		</div>
	);
}

screens.register({
	id: "home",
	component: lazyView(() => import("./HomeScreen").then(m => m.HomeScreen), HomeLoading, HomeFailed),
});
