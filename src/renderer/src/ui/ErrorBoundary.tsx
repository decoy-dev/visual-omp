import { Warning } from "@phosphor-icons/react";
import { Component, type ErrorInfo, Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { LoadError } from "../registry/loadError";
import { reportRendererError } from "../state/telemetry";
import { Button } from "./Button";
import { cn } from "./cn";
import { EmptyState } from "./Display";

export type ErrorBoundaryScope = "app" | "chat" | "pane";

export interface ErrorBoundaryProps {
	scope: ErrorBoundaryScope;
	resetKey?: string;
	children: ReactNode;
}

interface ErrorBoundaryState {
	error: unknown;
	attempt: number;
	prevResetKey: string | undefined;
}

function ErrorFallback({ scope, onRetry }: { scope: ErrorBoundaryScope; onRetry(): void }): ReactNode {
	const { t } = useTranslation("shell");
	const title =
		scope === "app"
			? t("error.appTitle", { defaultValue: "visual-omp ran into a problem" })
			: scope === "chat"
				? t("error.chatTitle", { defaultValue: "Something went wrong in this chat" })
				: t("error.paneTitle", { defaultValue: "Something went wrong in this panel" });
	return (
		<div
			role="alert"
			className={cn(
				"flex items-center justify-center p-6",
				scope === "app" ? "h-screen w-full bg-bg text-fg" : "min-h-0 flex-1",
			)}
		>
			<EmptyState
				icon={<Warning />}
				title={title}
				body={t("error.body", { defaultValue: "Try again, or reload the window if it keeps happening." })}
				actions={
					<>
						<Button onClick={onRetry}>{t("error.retry", { defaultValue: "Try again" })}</Button>
						{scope === "app" && (
							<Button
								variant="ghost"
								onClick={() => {
									void window.vomp?.invoke("window:reload").catch(() => window.location.reload());
								}}
							>
								{t("error.reload", { defaultValue: "Reload window" })}
							</Button>
						)}
					</>
				}
			/>
		</div>
	);
}

/** Isolates unexpected render errors to the crashed panel, chat or root window with recovery controls. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
	override state: ErrorBoundaryState = {
		error: null,
		attempt: 0,
		prevResetKey: this.props.resetKey,
	};

	static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
		return { error };
	}

	static getDerivedStateFromProps(props: ErrorBoundaryProps, state: ErrorBoundaryState): Partial<ErrorBoundaryState> | null {
		if (props.resetKey !== state.prevResetKey) {
			return {
				error: null,
				prevResetKey: props.resetKey,
				attempt: state.error !== null ? state.attempt + 1 : state.attempt,
			};
		}
		return null;
	}

	override componentDidCatch(error: Error, info: ErrorInfo): void {
		if (error instanceof LoadError) return;
		reportRendererError("boundary", error, {
			scope: this.props.scope,
			stack: info.componentStack || undefined,
		});
	}

	#retry = (): void => {
		this.setState(prev => ({ error: null, attempt: prev.attempt + 1 }));
	};

	override render(): ReactNode {
		if (this.state.error !== null) {
			if (this.state.error instanceof LoadError) throw this.state.error;
			return <ErrorFallback scope={this.props.scope} onRetry={this.#retry} />;
		}
		return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
	}
}
