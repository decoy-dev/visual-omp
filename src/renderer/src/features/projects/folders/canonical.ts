import { useEffect } from "react";
import { create } from "zustand";

export interface CanonicalProjectLookup {
	ready: boolean;
	path: string | null;
}

const PENDING: CanonicalProjectLookup = { ready: false, path: null };
const UNRESOLVED: CanonicalProjectLookup = { ready: true, path: null };

/** Display metadata only. Navigation and persisted project paths retain their original spelling. */
const useProjects = create<Record<string, CanonicalProjectLookup>>(() => ({}));

/** One bounded existing reference check per project supplies realpath identity and lookup completion. */
export function useCanonicalProjectLookup(projectPath: string | null): CanonicalProjectLookup {
	const entry = useProjects(state => (projectPath ? state[projectPath] : undefined));
	useEffect(() => {
		if (!projectPath) return;
		if (!window.vomp) {
			if (!Object.hasOwn(useProjects.getState(), projectPath)) {
				useProjects.setState({ [projectPath]: UNRESOLVED });
			}
			return;
		}
		if (Object.hasOwn(useProjects.getState(), projectPath)) return;
		// Reserve the in-flight lookup so sibling consumers share it while waiting for completion.
		useProjects.setState({ [projectPath]: PENDING });
		void window.vomp.invoke("fs:resolveRefs", { refs: [projectPath], bases: [] }).then(
			refs => {
				const folder = refs?.[0];
				useProjects.setState({
					[projectPath]: { ready: true, path: folder?.kind === "folder" ? folder.path : null },
				});
			},
			() => useProjects.setState({ [projectPath]: UNRESOLVED }),
		);
	}, [projectPath]);
	if (!projectPath) return UNRESOLVED;
	return entry ?? PENDING;
}

/** One bounded existing reference check per project supplies realpath identity for symlink-aware labels. */
export function useCanonicalProjectPath(projectPath: string | null): string | null {
	return useCanonicalProjectLookup(projectPath).path;
}
