// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../../i18n";
import {
	decompressGzipBounded,
	MeshPreview,
	MeshSizeLimitError,
	meshFormatInfo,
	parseGlb,
	parseGltf,
	parseMeshBytes,
	parseObj,
	parsePly,
	parseStl,
	readBoundedStream,
	UnsupportedMeshError,
	UnsupportedMeshCard,
} from "./MeshPreview";

function asciiBytes(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

function makeBinaryStl(triangles: Array<[number[], number[], number[]]>): Uint8Array {
	const buf = new ArrayBuffer(84 + triangles.length * 50);
	const view = new DataView(buf);
	// Start header with "solid " to verify binary detection ignores misleading text headers.
	new Uint8Array(buf).set(asciiBytes("solid binary-test"), 0);
	view.setUint32(80, triangles.length, true);
	triangles.forEach(([a, b, c], i) => {
		const off = 84 + i * 50;
		view.setFloat32(off + 12, a[0]!, true);
		view.setFloat32(off + 16, a[1]!, true);
		view.setFloat32(off + 20, a[2]!, true);
		view.setFloat32(off + 24, b[0]!, true);
		view.setFloat32(off + 28, b[1]!, true);
		view.setFloat32(off + 32, b[2]!, true);
		view.setFloat32(off + 36, c[0]!, true);
		view.setFloat32(off + 40, c[1]!, true);
		view.setFloat32(off + 44, c[2]!, true);
	});
	return new Uint8Array(buf);
}

function makeBinaryPly(): Uint8Array {
	const header = [
		"ply",
		"format binary_little_endian 1.0",
		"element vertex 3",
		"property float x",
		"property float y",
		"property float z",
		"property uchar red",
		"property uchar green",
		"property uchar blue",
		"element face 1",
		"property list uchar int vertex_indices",
		"end_header\n",
	].join("\n");
	const headerBytes = asciiBytes(header);
	const body = new ArrayBuffer(3 * 15 + 1 + 12);
	const view = new DataView(body);
	const verts: Array<[number, number, number, number, number, number]> = [
		[0, 0, 0, 255, 0, 0],
		[1, 0, 0, 0, 255, 0],
		[0, 1, 0, 0, 0, 255],
	];
	let off = 0;
	for (const [x, y, z, r, g, b] of verts) {
		view.setFloat32(off, x, true); off += 4;
		view.setFloat32(off, y, true); off += 4;
		view.setFloat32(off, z, true); off += 4;
		view.setUint8(off++, r);
		view.setUint8(off++, g);
		view.setUint8(off++, b);
	}
	view.setUint8(off++, 3);
	view.setInt32(off, 0, true); off += 4;
	view.setInt32(off, 1, true); off += 4;
	view.setInt32(off, 2, true);
	const out = new Uint8Array(headerBytes.length + body.byteLength);
	out.set(headerBytes, 0);
	out.set(new Uint8Array(body), headerBytes.length);
	return out;
}

function makeSharedAccessorGltfBin(): { doc: Record<string, unknown>; bin: Uint8Array } {
	const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
	const indices = new Uint16Array([0, 1, 2]);
	const bin = new Uint8Array(positions.byteLength + 8);
	bin.set(new Uint8Array(positions.buffer), 0);
	bin.set(new Uint8Array(indices.buffer), 36);
	const doc = {
		asset: { version: "2.0" },
		scene: 0,
		scenes: [{ nodes: [0, 1] }],
		nodes: [
			{ mesh: 0, translation: [0, 0, 0] },
			{ mesh: 0, translation: [2, 0, 0] },
		],
		meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
		accessors: [
			{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
			{ bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
		],
		bufferViews: [
			{ buffer: 0, byteOffset: 0, byteLength: 36 },
			{ buffer: 0, byteOffset: 36, byteLength: 6 },
		],
		buffers: [{ byteLength: bin.byteLength }],
	};
	return { doc, bin };
}

function makeGlb(doc: Record<string, unknown>, bin: Uint8Array): Uint8Array {
	const jsonRaw = asciiBytes(JSON.stringify(doc));
	const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
	const jsonBytes = new Uint8Array(jsonRaw.byteLength + jsonPad);
	jsonBytes.set(jsonRaw, 0);
	jsonBytes.fill(0x20, jsonRaw.byteLength);
	const binPad = (4 - (bin.byteLength % 4)) % 4;
	const binBytes = new Uint8Array(bin.byteLength + binPad);
	binBytes.set(bin, 0);
	const total = 12 + 8 + jsonBytes.byteLength + 8 + binBytes.byteLength;
	const out = new Uint8Array(total);
	const view = new DataView(out.buffer);
	view.setUint32(0, 0x46546c67, true);
	view.setUint32(4, 2, true);
	view.setUint32(8, total, true);
	view.setUint32(12, jsonBytes.byteLength, true);
	view.setUint32(16, 0x4e4f534a, true);
	out.set(jsonBytes, 20);
	const binOff = 20 + jsonBytes.byteLength;
	view.setUint32(binOff, binBytes.byteLength, true);
	view.setUint32(binOff + 4, 0x004e4942, true);
	out.set(binBytes, binOff + 8);
	return out;
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
		start(controller) {
			controller.enqueue(copy);
			controller.close();
		},
	}).pipeThrough(new CompressionStream("gzip"));
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		total += value.byteLength;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

describe("MeshPreview parsers and bounds", () => {
	it("classifies native, non-native, and allowlisted .gz mesh filenames", () => {
		expect(meshFormatInfo("part.STL")).toEqual({ ext: "stl", gzipped: false, native: true });
		expect(meshFormatInfo("scene.obj.gz")).toEqual({ ext: "obj", gzipped: true, native: true });
		expect(meshFormatInfo("rig.fbx.gz")).toEqual({ ext: "fbx", gzipped: true, native: false });
		expect(meshFormatInfo("asset.usdz")).toEqual({ ext: "usdz", gzipped: false, native: false });
		expect(meshFormatInfo("archive.tar.gz")).toBeNull();
	});

	it("parses binary STL even when header starts with solid", () => {
		const geo = parseStl(makeBinaryStl([[[0, 0, 0], [1, 0, 0], [0, 1, 0]]]));
		expect(geo.format).toBe("stl");
		expect(geo.triangleCount).toBe(1);
		expect(geo.vertexCount).toBe(3);
		expect(geo.normals[2]).toBeCloseTo(1, 5);
	});

	it("parses ASCII STL", () => {
		const stl = `solid tri
facet normal 0 0 1
  outer loop
    vertex 0 0 0
    vertex 2 0 0
    vertex 0 2 0
  endloop
endfacet
endsolid tri`;
		const geo = parseStl(asciiBytes(stl));
		expect(geo.triangleCount).toBe(1);
		expect(geo.radius).toBeGreaterThan(0);
	});

	it("parses OBJ with quad fan triangulation and vertex colors", () => {
		const obj = `
v 0 0 0 1 0 0
v 1 0 0 0 1 0
v 1 1 0 0 0 1
v 0 1 0 1 1 0
f 1 2 3 4
`;
		const geo = parseObj(asciiBytes(obj));
		expect(geo.format).toBe("obj");
		expect(geo.triangleCount).toBe(2);
		expect(geo.vertexCount).toBe(6);
		expect(geo.colors).toBeDefined();
		expect(geo.colors?.[0]).toBeCloseTo(1, 5);
	});

	it("parses ASCII and binary little-endian PLY", () => {
		const asciiPly = `ply
format ascii 1.0
element vertex 3
property float x
property float y
property float z
element face 1
property list uchar int vertex_indices
end_header
0 0 0
1 0 0
0 1 0
3 0 1 2
`;
		expect(parsePly(asciiBytes(asciiPly)).triangleCount).toBe(1);
		const binGeo = parsePly(makeBinaryPly());
		expect(binGeo.triangleCount).toBe(1);
		expect(binGeo.colors?.[0]).toBeCloseTo(1, 5);
	});

	it("parses GLB and reuses cached glTF accessors across repeated nodes", () => {
		const { doc, bin } = makeSharedAccessorGltfBin();
		const geo = parseGlb(makeGlb(doc, bin));
		expect(geo.format).toBe("glb");
		expect(geo.triangleCount).toBe(2);
		expect(geo.stats?.accessorDecodes).toBe(2);
	});

	it("enforces aggregate triangle limits across all glTF node instances", () => {
		const { doc, bin } = makeSharedAccessorGltfBin();
		expect(() => parseGlb(makeGlb(doc, bin), { maxTriangles: 1 })).toThrow(MeshSizeLimitError);
	});

	it("parses embedded data-URI glTF and rejects external URI glTF", () => {
		const { doc, bin } = makeSharedAccessorGltfBin();
		const b64 = btoa(String.fromCharCode(...bin));
		const embedded = { ...doc, buffers: [{ uri: `data:application/octet-stream;base64,${b64}`, byteLength: bin.byteLength }] };
		const geo = parseGltf(asciiBytes(JSON.stringify(embedded)));
		expect(geo.triangleCount).toBe(2);
		expect(geo.stats?.accessorDecodes).toBe(2);

		const external = { ...doc, buffers: [{ uri: "scene.bin", byteLength: bin.byteLength }] };
		expect(() => parseGltf(asciiBytes(JSON.stringify(external)))).toThrow(UnsupportedMeshError);
	});

	it("rejects exponential glTF DAGs, aggregate POSITION overflow, oversized indices, and malformed PLY counts", () => {
		// Depth-14 binary DAG visits 2^15 - 1 = 32767 nodes (> 4096 cap) without cycling.
		const dagNodes = Array.from({ length: 15 }, (_, i) => (i < 14 ? { children: [i + 1, i + 1] } : {}));
		const dagDoc = { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: dagNodes };
		expect(() => parseGltf(asciiBytes(JSON.stringify(dagDoc)))).toThrow(MeshSizeLimitError);

		// Two distinct POSITION accessors of 3 vertices each exceed maxVertices: 5 in aggregate.
		const posBytes = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
		const b64 = btoa(String.fromCharCode(...posBytes));
		const multiPrim = {
			asset: { version: "2.0" },
			buffers: [{ uri: `data:application/octet-stream;base64,${b64}`, byteLength: posBytes.byteLength }],
			bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: posBytes.byteLength }],
			accessors: [
				{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
				{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
			],
			meshes: [{ primitives: [{ attributes: { POSITION: 0 } }, { attributes: { POSITION: 1 } }] }],
		};
		expect(() => parseGltf(asciiBytes(JSON.stringify(multiPrim)), { maxVertices: 5 })).toThrow(MeshSizeLimitError);

		// Indices accessor count > maxTriangles * 3 rejected before decoding.
		const idxBytes = new Uint8Array(new Uint16Array([0, 1, 2, 0, 1, 2]).buffer);
		const combined = new Uint8Array(posBytes.byteLength + idxBytes.byteLength);
		combined.set(posBytes, 0);
		combined.set(idxBytes, posBytes.byteLength);
		const idxDoc = {
			asset: { version: "2.0" },
			buffers: [{ uri: `data:application/octet-stream;base64,${btoa(String.fromCharCode(...combined))}`, byteLength: combined.byteLength }],
			bufferViews: [
				{ buffer: 0, byteOffset: 0, byteLength: posBytes.byteLength },
				{ buffer: 0, byteOffset: posBytes.byteLength, byteLength: idxBytes.byteLength },
			],
			accessors: [
				{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
				{ bufferView: 1, componentType: 5123, count: 6, type: "SCALAR" },
			],
			meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
		};
		expect(() => parseGltf(asciiBytes(JSON.stringify(idxDoc)), { maxTriangles: 1 })).toThrow(MeshSizeLimitError);

		// ASCII PLY face list length exceeding remaining tokens.
		const badAsciiPly = `ply
format ascii 1.0
element vertex 3
property float x
property float y
property float z
element face 1
property list uchar int vertex_indices
end_header
0 0 0
1 0 0
0 1 0
999999 0 1 2
`;
		expect(() => parsePly(asciiBytes(badAsciiPly))).toThrow();

		// Binary PLY zero-property element with excessive count.
		const zeroPropPly = `ply
format binary_little_endian 1.0
element vertex 3
property float x
property float y
property float z
element face 1
property list uchar int vertex_indices
element comment_blob 100000000
end_header
`;
		const zeroBuf = new Uint8Array(asciiBytes(zeroPropPly).byteLength + 36 + 13);
		zeroBuf.set(asciiBytes(zeroPropPly), 0);
		expect(() => parsePly(zeroBuf, { maxVertices: 100 })).toThrow(MeshSizeLimitError);
	});

	it("rejects oversized binary PLY face lists before allocation", () => {
		const header = [
			"ply",
			"format binary_little_endian 1.0",
			"element vertex 3",
			"property float x",
			"property float y",
			"property float z",
			"element face 1",
			"property list uchar uchar vertex_indices",
			"end_header\n",
		].join("\n");
		const headerBytes = asciiBytes(header);
		const faceLen = 20;
		const body = new Uint8Array(3 * 12 + 1 + faceLen);
		body[36] = faceLen;
		const buf = new Uint8Array(headerBytes.length + body.byteLength);
		buf.set(headerBytes, 0);
		buf.set(body, headerBytes.length);
		expect(() => parsePly(buf, { maxTriangles: 5 })).toThrow(MeshSizeLimitError);
	});

	it("bounds OBJ vertex normals and polygon face vertex lists against configured limits", () => {
		const normalsObj = "v 0 0 0\nv 1 0 0\nv 0 1 0\nvn 0 0 1\nvn 0 0 1\nvn 0 0 1\nvn 0 0 1\nf 1//1 2//2 3//3\n";
		expect(() => parseObj(asciiBytes(normalsObj), { maxVertices: 3 })).toThrow(MeshSizeLimitError);

		const giantFace = `v 0 0 0\nv 1 0 0\nv 0 1 0\nf ${Array.from({ length: 10 }, () => "1").join(" ")}\n`;
		expect(() => parseObj(asciiBytes(giantFace), { maxTriangles: 5 })).toThrow(MeshSizeLimitError);
	});

	it("ignores Object.prototype keys in PLY and glTF lookup tables", () => {
		const protoPly = [
			"ply",
			"format ascii 1.0",
			"element vertex 3",
			"property constructor x",
			"property float y",
			"property float z",
			"element face 1",
			"property list uchar int vertex_indices",
			"end_header\n",
		].join("\n");
		expect(() => parsePly(asciiBytes(protoPly))).toThrow(UnsupportedMeshError);

		const { doc, bin } = makeSharedAccessorGltfBin();
		const badTypeDoc = structuredClone(doc) as { accessors: Array<{ type: string; componentType: number | string }> };
		badTypeDoc.accessors[0]!.type = "toString";
		expect(() => parseGlb(makeGlb(badTypeDoc, bin))).toThrow(UnsupportedMeshError);

		const badCompDoc = structuredClone(doc) as { accessors: Array<{ type: string; componentType: number | string }> };
		badCompDoc.accessors[0]!.componentType = "constructor";
		expect(() => parseGlb(makeGlb(badCompDoc, bin))).toThrow(UnsupportedMeshError);
	});

	it("rejects non-integer, negative, and NaN glTF bufferView and accessor offsets", () => {
		const { doc, bin } = makeSharedAccessorGltfBin();
		const binBase64 = btoa(String.fromCharCode(...bin));
		const mutations: Array<(clone: { bufferViews: Array<Record<string, unknown>>; accessors: Array<Record<string, unknown>> }) => void> = [
			c => { c.bufferViews[0]!.byteLength = 12.5; },
			c => { c.bufferViews[0]!.byteLength = -1; },
			c => { c.bufferViews[0]!.byteLength = Number.NaN; },
			c => { c.bufferViews[0]!.byteOffset = 1.5; },
			c => { c.bufferViews[0]!.byteStride = 12.5; },
			c => { c.accessors[0]!.byteOffset = 0.5; },
			c => { c.accessors[0]!.byteOffset = -4; },
		];
		for (const mutate of mutations) {
			const clone = structuredClone(doc) as { bufferViews: Array<Record<string, unknown>>; accessors: Array<Record<string, unknown>> };
			mutate(clone);
			expect(() => parseGltf(asciiBytes(JSON.stringify({
				...clone,
				buffers: [{ byteLength: bin.byteLength, uri: `data:application/octet-stream;base64,${binBase64}` }],
			})))).toThrow(/glTF|bufferView|accessor/i);
		}
	});

	it("decompresses gzipped meshes within bounds and cancels the reader on overflow", async () => {
		const stl = makeBinaryStl([[[0, 0, 0], [1, 0, 0], [0, 1, 0]]]);
		const gz = await gzipBytes(stl);
		const parsed = await parseMeshBytes(gz, "part.stl.gz");
		expect(parsed.triangleCount).toBe(1);

		const big = new Uint8Array(4096);
		const bigGz = await gzipBytes(big);
		await expect(decompressGzipBounded(bigGz, 1024)).rejects.toThrow(MeshSizeLimitError);

		const cancel = vi.fn(async () => {});
		let reads = 0;
		const mockReader = {
			read: vi.fn(async () => {
				reads++;
				return reads <= 3 ? { done: false, value: new Uint8Array(600) } : { done: true, value: undefined };
			}),
			cancel,
			releaseLock: vi.fn(),
		} as unknown as ReadableStreamDefaultReader<Uint8Array>;
		await expect(readBoundedStream(mockReader, 1000)).rejects.toThrow(MeshSizeLimitError);
		expect(cancel).toHaveBeenCalledTimes(1);
	});
});

describe("MeshPreview UI", () => {
	let host: HTMLDivElement;
	let root: Root;

	beforeEach(async () => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		await i18n.loadNamespaces("panes");
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		host.remove();
	});

	it("renders a wrapping UnsupportedMeshCard for non-native formats", async () => {
		await act(async () => {
			root.render(createElement(UnsupportedMeshCard, { name: "very_long_character_rig_model_export_final.fbx", formatLabel: "FBX" }));
		});
		expect(host.textContent).toContain("FBX");
		expect(host.textContent).toContain("Inline preview does not support FBX files.");
		expect(host.firstElementChild?.className).toContain("overflow-hidden");
	});

	it("renders unsupported fallback directly for .fbx paths without fetching", async () => {
		await act(async () => {
			root.render(createElement(MeshPreview, { path: "/tmp/model.fbx" }));
		});
		expect(host.textContent).toContain("FBX");
		expect(host.querySelector("canvas")).toBeNull();
	});
});
