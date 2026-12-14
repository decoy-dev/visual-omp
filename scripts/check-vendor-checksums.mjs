import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const defaultRootDir = fileURLToPath(new URL("..", import.meta.url));
const defaultManifestPath = fileURLToPath(new URL("./vendor-manifest.json", import.meta.url));

/** Verify every verbatim vendored file in the manifest against its recorded SHA-256 checksum. */
export async function verifyVendorChecksums(rootDir = defaultRootDir, manifestPath = defaultManifestPath) {
	const rawManifest = await readFile(resolve(rootDir, manifestPath), "utf8");
	const manifest = JSON.parse(rawManifest);
	if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.files) || manifest.files.length === 0) {
		throw new Error("Invalid vendor manifest schema.");
	}
	const results = [];
	const mismatches = [];
	for (const entry of manifest.files) {
		if (!entry || typeof entry.localPath !== "string" || typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(entry.sha256)) {
			throw new Error(`Invalid vendor manifest entry: ${JSON.stringify(entry)}`);
		}
		const target = resolve(rootDir, entry.localPath);
		const expected = entry.sha256.toLowerCase();
		let actual = null;
		try {
			const bytes = await readFile(target);
			actual = createHash("sha256").update(bytes).digest("hex");
		} catch (error) {
			mismatches.push({
				localPath: entry.localPath,
				expected,
				actual: null,
				error: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		if (actual !== expected) {
			mismatches.push({ localPath: entry.localPath, expected, actual, error: null });
		} else {
			results.push({ localPath: entry.localPath, sha256: actual });
		}
	}
	if (mismatches.length > 0) {
		const details = mismatches
			.map(item => (item.actual ? `${item.localPath}: expected ${item.expected}, got ${item.actual}` : `${item.localPath}: missing (${item.error})`))
			.join("\n");
		throw new Error(`Vendor checksum mismatch:\n${details}`);
	}
	return { ref: manifest.ref, commit: manifest.commit, checked: results.length, files: results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	try {
		if (process.argv.length > 4) throw new Error("Usage: node scripts/check-vendor-checksums.mjs [rootDir] [manifestPath]");
		const summary = await verifyVendorChecksums(process.argv[2], process.argv[3]);
		console.log(`Vendor checksums verified: ${summary.checked} file(s) match ${summary.ref} (${summary.commit}).`);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
