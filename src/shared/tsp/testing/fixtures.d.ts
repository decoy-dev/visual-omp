declare module "virtual:vomp-tsp-fixtures" {
	/**
	 * Synchronously read a UTF-8 fixture file relative to `src/main/omp/tsp/fixtures`
	 * using forward-slash segments (for example, `"18.15.0/extensions.messages.jsonl"`).
	 * Returns `undefined` when the file does not exist; caches successful reads in memory.
	 */
	export function readTspFixture(relativePath: string): string | undefined;
}
