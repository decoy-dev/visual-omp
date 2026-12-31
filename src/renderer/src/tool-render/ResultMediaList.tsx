import type { ReactNode } from "react";
import { lazy, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { type FileSource, sourceForGrant } from "../features/panes/file-source";
import { imageDisplayName, PathText, ResultImageViewer, Row } from "./parts";

const MEDIA_VIDEO_RE = /\.(?:mp4|m4v|webm|mov)$/i;
const MEDIA_AUDIO_RE = /\.(?:mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i;
const MEDIA_IMAGE_RE = /\.(?:png|apng|jpe?g|jfif|gif|webp|avif|bmp|ico|svg)$/i;
const MEDIA_MODEL_RE = /\.(?:(?:obj|ply|wrl|vrml|x3dv|stl|gltf|glb|fbx|usd|usda|usdc|3ds)(?:\.gz)?|wrz|x3dvz|usdz)$/i;

/** Lazy-loaded so ZERO 3D parser or WebGL2 code enters the eager renderer entry chunk. */
const LazyMeshPreview = lazy(() =>
	import("../features/panes/MeshPreview").then(mod => ({ default: mod.MeshPreview })),
);

type ResultMediaKind = "video" | "audio" | "image" | "model" | "other";

function mediaKindOf(path: string): ResultMediaKind {
	if (MEDIA_VIDEO_RE.test(path)) return "video";
	if (MEDIA_AUDIO_RE.test(path)) return "audio";
	if (MEDIA_IMAGE_RE.test(path)) return "image";
	if (MEDIA_MODEL_RE.test(path)) return "model";
	return "other";
}

function useScopedMediaSrc(path: string): { src: string | null; failed: boolean } {
	const [state, setState] = useState<{ path: string; src: string | null; failed: boolean } | null>(null);
	useEffect(() => {
		if (typeof window === "undefined" || typeof window.vomp?.invoke !== "function") return;
		let live = true;
		let source: FileSource | null = null;
		void window.vomp
			.invoke("preview:grant", { path, root: null, related: [], fileOnly: true })
			.then(grant => {
				const next = sourceForGrant(grant);
				if (!live) {
					next.release();
					return;
				}
				source = next;
				setState({ path, src: next.src, failed: false });
			})
			.catch(() => {
				if (live) setState({ path, src: null, failed: true });
			});
		return () => {
			live = false;
			source?.release();
		};
	}, [path]);
	return state?.path === path ? state : { src: null, failed: false };
}

function ResultAvMedia({ path, kind }: { path: string; kind: "video" | "audio" }): ReactNode {
	const { t } = useTranslation("tools");
	const { src, failed } = useScopedMediaSrc(path);
	const [mediaError, setMediaError] = useState(false);
	const name = imageDisplayName(path, 0);
	return (
		<div className="tv-list">
			<Row k={kind}>
				<PathText path={path} literal />
			</Row>
			{failed || mediaError ? (
				<span className="tv-muted">{t("media.unavailable", "This media file could not be displayed.")}</span>
			) : src ? (
				kind === "video" ? (
					<video
						src={src}
						controls
						preload="metadata"
						width={480}
						height={270}
						aria-label={name}
						style={{ width: "100%", height: "auto", maxHeight: 320, borderRadius: 6 }}
						onError={() => setMediaError(true)}
					/>
				) : (
					<audio
						src={src}
						controls
						preload="metadata"
						aria-label={name}
						style={{ width: "100%" }}
						onError={() => setMediaError(true)}
					/>
				)
			) : (
				<span className="tv-muted">{t("media.loading", "Loading media preview…")}</span>
			)}
		</div>
	);
}

function ResultPathImage({ path }: { path: string }): ReactNode {
	const { src, failed } = useScopedMediaSrc(path);
	const [open, setOpen] = useState(false);
	const [imgError, setImgError] = useState(false);
	const name = imageDisplayName(path, 0);
	if (failed || imgError || !src) return <Row k="image"><PathText path={path} literal /></Row>;
	return (
		<>
			<button type="button" className="tv-img-btn" data-context-path={path} onClick={() => setOpen(true)} aria-label={`Open ${name}`}>
				<img className="tv-img" src={src} crossOrigin="anonymous" alt={name} onError={() => setImgError(true)} />
			</button>
			{open && (
				<Suspense fallback={null}>
					<ResultImageViewer src={src} alt={name} name={name} path={path} onClose={() => setOpen(false)} />
				</Suspense>
			)}
		</>
	);
}

/** Inline previews for `read` (`details.mediaPath`) and `eval` (`details.mediaPaths`). */
export function ResultMediaList({ paths, skipImages = false }: { paths: readonly string[]; skipImages?: boolean }): ReactNode {
	const { t } = useTranslation("tools");
	const unique = [...new Set(paths.filter(p => typeof p === "string" && p.trim().length > 0))];
	const visible = skipImages ? unique.filter(p => mediaKindOf(p) !== "image") : unique;
	if (visible.length === 0) return null;
	return (
		<div className="tv-list">
			{visible.map(path => {
				const kind = mediaKindOf(path);
				if (kind === "model") {
					return (
						<Suspense key={path} fallback={<Row k="3d"><span className="tv-muted">{t("media.loadingMesh", "Loading 3D preview…")}</span></Row>}>
							<LazyMeshPreview path={path} compact />
						</Suspense>
					);
				}
				if (kind === "video" || kind === "audio") return <ResultAvMedia key={path} path={path} kind={kind} />;
				if (kind === "image") return <ResultPathImage key={path} path={path} />;
				return <Row key={path} k="media"><PathText path={path} literal /></Row>;
			})}
		</div>
	);
}
