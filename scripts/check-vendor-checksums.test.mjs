import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyVendorChecksums } from "./check-vendor-checksums.mjs";

const sha256 = text => createHash("sha256").update(text).digest("hex");

test("verifyVendorChecksums passes on matching verbatim vendor files", async () => {
	const result = await verifyVendorChecksums();
	assert.equal(result.checked, 5);
	assert.equal(result.ref, "v19.4.11");
});

test("verifyVendorChecksums fails on tampered or missing vendor files", async t => {
	const dir = await mkdtemp(join(tmpdir(), "vomp-vendor-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "vendor"), { recursive: true });
	const fileA = join(dir, "vendor", "a.ts");
	const contentA = "export const a = 1;\n";
	await writeFile(fileA, contentA, "utf8");
	const manifestPath = join(dir, "manifest.json");
	await writeFile(
		manifestPath,
		JSON.stringify({
			schemaVersion: 1,
			ref: "v19.4.11",
			commit: "466650e50829dfbc461ec28540dc2394d9cabe0f",
			files: [{ localPath: "vendor/a.ts", sha256: sha256(contentA) }],
		}),
		"utf8",
	);

	const ok = await verifyVendorChecksums(dir, manifestPath);
	assert.equal(ok.checked, 1);

	await writeFile(fileA, "export const a = 2;\n", "utf8");
	await assert.rejects(() => verifyVendorChecksums(dir, manifestPath), /Vendor checksum mismatch:[\s\S]*vendor\/a\.ts: expected/);

	await rm(fileA);
	await assert.rejects(() => verifyVendorChecksums(dir, manifestPath), /Vendor checksum mismatch:[\s\S]*vendor\/a\.ts: missing/);
});
