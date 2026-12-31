/**
 * Lazy, zero-dependency 3D mesh preview for inline tool cards and the Files pane.
 * Supports binary/ASCII STL, OBJ, ASCII/binary-little-endian PLY, GLB, and embedded/data-URI glTF
 * (including allowlisted `.gz` wrappers) with bounded decompression and WebGL2 + Canvas2D rendering.
 */
import { ArrowSquareOut, ArrowsOut, Cube, FolderSimpleDashed } from "@phosphor-icons/react";
import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, cn, Dialog, DialogContent, IconButton, Spinner } from "../../ui";
import { openWithDefaultApp, revealLabel } from "../../ui/contextActions";
import { focusRingInset } from "../../ui/styles";
import { type FileSource, grantFileSource } from "./file-source";

export const MAX_COMPRESSED_MESH_BYTES = 32 * 1024 * 1024;
export const MAX_DECOMPRESSED_MESH_BYTES = 64 * 1024 * 1024;
export const MAX_MESH_TRIANGLES = 250_000;
export const MAX_MESH_VERTICES = 750_000;
const MAX_GLTF_NODE_DEPTH = 64;
const MAX_GLTF_NODE_VISITS = 4096;
const MAX_PLY_HEADER_BYTES = 64 * 1024;
const MAX_CANVAS2D_TRIANGLES = 8_000;
const DEFAULT_YAW = 0.65;
const DEFAULT_PITCH = 0.42;
const MIN_PITCH = -1.52;
const MAX_PITCH = 1.52;

export type NativeMeshFormat = "stl" | "obj" | "ply" | "glb" | "gltf";

export const NATIVE_MESH_EXTENSIONS = new Set<NativeMeshFormat>(["stl", "obj", "ply", "glb", "gltf"]);
const MODEL_GZ_EXTENSIONS = new Set(["obj", "ply", "wrl", "vrml", "x3dv", "stl", "gltf", "glb", "fbx", "usd", "usda", "usdc", "3ds"]);

export class MeshSizeLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MeshSizeLimitError";
	}
}

export class UnsupportedMeshError extends Error {
	readonly reason: "format" | "external";
	constructor(message: string, reason: "format" | "external" = "format") {
		super(message);
		this.name = "UnsupportedMeshError";
		this.reason = reason;
	}
}

export class MeshParseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MeshParseError";
	}
}

export interface MeshLimits {
	maxVertices?: number;
	maxTriangles?: number;
	maxDecompressedBytes?: number;
}

export interface MeshStats {
	accessorDecodes: number;
}

export interface MeshGeometry {
	positions: Float32Array;
	normals: Float32Array;
	colors?: Float32Array;
	vertexCount: number;
	triangleCount: number;
	center: [number, number, number];
	radius: number;
	format: NativeMeshFormat;
	stats?: MeshStats;
}

interface OrbitState {
	yaw: number;
	pitch: number;
	zoom: number;
}

const DEFAULT_ORBIT: OrbitState = { yaw: DEFAULT_YAW, pitch: DEFAULT_PITCH, zoom: 1 };

function baseNameOf(path: string): string {
	return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1) || path;
}

/** Return the inner 3D format extension and whether it is gzip-wrapped, or null when unrecognized. */
export function meshFormatInfo(path: string): { ext: string; gzipped: boolean; native: boolean } | null {
	const name = baseNameOf(path).toLowerCase();
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return null;
	const ext = name.slice(dot + 1);
	if (ext === "gz") {
		const stem = name.slice(0, dot);
		const innerDot = stem.lastIndexOf(".");
		if (innerDot <= 0) return null;
		const inner = stem.slice(innerDot + 1);
		if (!MODEL_GZ_EXTENSIONS.has(inner)) return null;
		return { ext: inner, gzipped: true, native: NATIVE_MESH_EXTENSIONS.has(inner as NativeMeshFormat) };
	}
	if (NATIVE_MESH_EXTENSIONS.has(ext as NativeMeshFormat)) return { ext, gzipped: false, native: true };
	if (MODEL_GZ_EXTENSIONS.has(ext) || ext === "usdz" || ext === "wrz" || ext === "x3dvz") {
		return { ext, gzipped: false, native: false };
	}
	return null;
}

function isGzipMagic(bytes: Uint8Array): boolean {
	return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** Read chunks from a stream reader up to `limitBytes`, cancelling immediately on overflow or abort. */
export async function readBoundedStream(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	limitBytes: number,
	signal?: AbortSignal,
	label = "mesh",
): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		while (true) {
			if (signal?.aborted) {
				await reader.cancel().catch(() => {});
				throw new DOMException("The mesh load was aborted.", "AbortError");
			}
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > limitBytes) {
				await reader.cancel().catch(() => {});
				throw new MeshSizeLimitError(`The ${label} exceeds the ${Math.round(limitBytes / (1024 * 1024))} MiB limit.`);
			}
			chunks.push(value);
		}
		if (signal?.aborted) throw new DOMException("The mesh load was aborted.", "AbortError");
		const out = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			out.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return out;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
}

/** Decompress gzip bytes with a hard output byte limit, cancelling the reader on overflow or abort. */
export async function decompressGzipBounded(
	bytes: Uint8Array,
	limitBytes = MAX_DECOMPRESSED_MESH_BYTES,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	if (bytes.byteLength === 0) throw new MeshParseError("Empty gzip stream.");
	if (typeof DecompressionStream !== "function") {
		throw new UnsupportedMeshError("Gzip decompression is unavailable in this environment.");
	}
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
		start(controller) {
			controller.enqueue(copy);
			controller.close();
		},
	});
	const reader = source.pipeThrough(new DecompressionStream("gzip")).getReader();
	return readBoundedStream(reader, limitBytes, signal, "decompressed mesh");
}

function limitsOf(limits?: MeshLimits): { maxVertices: number; maxTriangles: number; maxDecompressedBytes: number } {
	return {
		maxVertices: limits?.maxVertices ?? MAX_MESH_VERTICES,
		maxTriangles: limits?.maxTriangles ?? MAX_MESH_TRIANGLES,
		maxDecompressedBytes: limits?.maxDecompressedBytes ?? MAX_DECOMPRESSED_MESH_BYTES,
	};
}

function computeBounds(positions: Float32Array): { center: [number, number, number]; radius: number } {
	if (positions.length < 3) return { center: [0, 0, 0], radius: 1 };
	let minX = Infinity, minY = Infinity, minZ = Infinity;
	let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
	for (let i = 0; i < positions.length; i += 3) {
		const x = positions[i] ?? 0;
		const y = positions[i + 1] ?? 0;
		const z = positions[i + 2] ?? 0;
		if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
		if (x < minX) minX = x;
		if (y < minY) minY = y;
		if (z < minZ) minZ = z;
		if (x > maxX) maxX = x;
		if (y > maxY) maxY = y;
		if (z > maxZ) maxZ = z;
	}
	if (!Number.isFinite(minX)) return { center: [0, 0, 0], radius: 1 };
	const cx = (minX + maxX) * 0.5;
	const cy = (minY + maxY) * 0.5;
	const cz = (minZ + maxZ) * 0.5;
	let maxR2 = 0;
	for (let i = 0; i < positions.length; i += 3) {
		const dx = (positions[i] ?? cx) - cx;
		const dy = (positions[i + 1] ?? cy) - cy;
		const dz = (positions[i + 2] ?? cz) - cz;
		const r2 = dx * dx + dy * dy + dz * dz;
		if (Number.isFinite(r2) && r2 > maxR2) maxR2 = r2;
	}
	const radius = Math.sqrt(maxR2);
	return { center: [cx, cy, cz], radius: radius > 1e-6 ? radius : 1 };
}

function faceNormal(
	ax: number, ay: number, az: number,
	bx: number, by: number, bz: number,
	cx: number, cy: number, cz: number,
): [number, number, number] {
	const ux = bx - ax, uy = by - ay, uz = bz - az;
	const vx = cx - ax, vy = cy - ay, vz = cz - az;
	const nx = uy * vz - uz * vy;
	const ny = uz * vx - ux * vz;
	const nz = ux * vy - uy * vx;
	const len = Math.hypot(nx, ny, nz);
	if (len < 1e-12 || !Number.isFinite(len)) return [0, 1, 0];
	return [nx / len, ny / len, nz / len];
}

function normalize3(x: number, y: number, z: number): [number, number, number] {
	const len = Math.hypot(x, y, z);
	if (len < 1e-12 || !Number.isFinite(len)) return [0, 1, 0];
	return [x / len, y / len, z / len];
}

function checkTriangleBudget(nextTriangles: number, maxTriangles: number, maxVertices: number): void {
	if (nextTriangles > maxTriangles) {
		throw new MeshSizeLimitError(`Mesh exceeds the ${maxTriangles.toLocaleString()} triangle limit.`);
	}
	if (nextTriangles * 3 > maxVertices) {
		throw new MeshSizeLimitError(`Mesh exceeds the ${maxVertices.toLocaleString()} vertex limit.`);
	}
}

function finalizeGeometry(
	format: NativeMeshFormat,
	positions: Float32Array,
	normals: Float32Array,
	colors?: Float32Array,
	stats?: MeshStats,
): MeshGeometry {
	const vertexCount = positions.length / 3;
	const triangleCount = Math.floor(vertexCount / 3);
	if (triangleCount === 0) throw new MeshParseError("No triangles found in mesh.");
	const { center, radius } = computeBounds(positions);
	return { positions, normals, ...(colors ? { colors } : {}), vertexCount, triangleCount, center, radius, format, ...(stats ? { stats } : {}) };
}

/** Parse binary or ASCII STL into non-indexed triangles. */
export function parseStl(bytes: Uint8Array, limits?: MeshLimits): MeshGeometry {
	const { maxTriangles, maxVertices } = limitsOf(limits);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const isBinary = bytes.byteLength >= 84 && 84 + view.getUint32(80, true) * 50 === bytes.byteLength;
	if (isBinary) {
		const triCount = view.getUint32(80, true);
		checkTriangleBudget(triCount, maxTriangles, maxVertices);
		const positions = new Float32Array(triCount * 9);
		const normals = new Float32Array(triCount * 9);
		for (let i = 0; i < triCount; i++) {
			const off = 84 + i * 50;
			let nx = view.getFloat32(off, true);
			let ny = view.getFloat32(off + 4, true);
			let nz = view.getFloat32(off + 8, true);
			const ax = view.getFloat32(off + 12, true), ay = view.getFloat32(off + 16, true), az = view.getFloat32(off + 20, true);
			const bx = view.getFloat32(off + 24, true), by = view.getFloat32(off + 28, true), bz = view.getFloat32(off + 32, true);
			const cx = view.getFloat32(off + 36, true), cy = view.getFloat32(off + 40, true), cz = view.getFloat32(off + 44, true);
			const len = Math.hypot(nx, ny, nz);
			if (len < 1e-12 || !Number.isFinite(len)) [nx, ny, nz] = faceNormal(ax, ay, az, bx, by, bz, cx, cy, cz);
			else { nx /= len; ny /= len; nz /= len; }
			const out = i * 9;
			positions[out] = ax; positions[out + 1] = ay; positions[out + 2] = az;
			positions[out + 3] = bx; positions[out + 4] = by; positions[out + 5] = bz;
			positions[out + 6] = cx; positions[out + 7] = cy; positions[out + 8] = cz;
			normals[out] = nx; normals[out + 1] = ny; normals[out + 2] = nz;
			normals[out + 3] = nx; normals[out + 4] = ny; normals[out + 5] = nz;
			normals[out + 6] = nx; normals[out + 7] = ny; normals[out + 8] = nz;
		}
		return finalizeGeometry("stl", positions, normals);
	}
	const text = new TextDecoder().decode(bytes);
	const positions: number[] = [];
	const normals: number[] = [];
	let curNormal: [number, number, number] | null = null;
	let verts: number[] = [];
	let triCount = 0;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line.startsWith("facet normal")) {
			const parts = line.split(/\s+/);
			const nx = Number(parts[2]), ny = Number(parts[3]), nz = Number(parts[4]);
			const len = Math.hypot(nx, ny, nz);
			curNormal = Number.isFinite(len) && len >= 1e-12 ? [nx / len, ny / len, nz / len] : null;
			verts = [];
		} else if (line.startsWith("vertex")) {
			const parts = line.split(/\s+/);
			const x = Number(parts[1]), y = Number(parts[2]), z = Number(parts[3]);
			if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
			verts.push(x, y, z);
			if (verts.length === 9) {
				triCount++;
				checkTriangleBudget(triCount, maxTriangles, maxVertices);
				const n = curNormal ?? faceNormal(verts[0]!, verts[1]!, verts[2]!, verts[3]!, verts[4]!, verts[5]!, verts[6]!, verts[7]!, verts[8]!);
				positions.push(...verts);
				normals.push(n[0], n[1], n[2], n[0], n[1], n[2], n[0], n[1], n[2]);
				verts = [];
			}
		}
	}
	return finalizeGeometry("stl", new Float32Array(positions), new Float32Array(normals));
}

function resolveObjIndex(raw: string, length: number): number {
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed === 0) return -1;
	const idx = parsed > 0 ? parsed - 1 : length + parsed;
	return idx >= 0 && idx < length ? idx : -1;
}

/** Parse Wavefront OBJ into non-indexed triangles, supporting n-gon fan triangulation and vertex colors. */
export function parseObj(bytes: Uint8Array, limits?: MeshLimits): MeshGeometry {
	const { maxTriangles, maxVertices } = limitsOf(limits);
	const text = new TextDecoder().decode(bytes);
	const verts: number[] = [];
	const vColors: number[] = [];
	let hasColors = false;
	const norms: number[] = [];
	const positions: number[] = [];
	const normals: number[] = [];
	const colors: number[] = [];
	let triCount = 0;

	for (const rawLine of text.split(/\r?\n/)) {
		const hash = rawLine.indexOf("#");
		const line = (hash >= 0 ? rawLine.slice(0, hash) : rawLine).trim();
		if (!line) continue;
		const parts = line.split(/\s+/);
		const head = parts[0];
		if (head === "v" && parts.length >= 4) {
			if (verts.length / 3 + 1 > maxVertices) {
				throw new MeshSizeLimitError(`Mesh exceeds the ${maxVertices.toLocaleString()} vertex limit.`);
			}
			const x = Number(parts[1]), y = Number(parts[2]), z = Number(parts[3]);
			if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
			verts.push(x, y, z);
			if (parts.length >= 7) {
				const r = Number(parts[4]), g = Number(parts[5]), b = Number(parts[6]);
				if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
					vColors.push(Math.min(1, Math.max(0, r)), Math.min(1, Math.max(0, g)), Math.min(1, Math.max(0, b)));
					hasColors = true;
				} else vColors.push(0.75, 0.78, 0.8);
			} else {
				vColors.push(0.75, 0.78, 0.8);
			}
		} else if (head === "vn" && parts.length >= 4) {
			if (norms.length / 3 + 1 > maxVertices) {
				throw new MeshSizeLimitError(`Mesh exceeds the ${maxVertices.toLocaleString()} vertex limit.`);
			}
			const [nx, ny, nz] = normalize3(Number(parts[1]), Number(parts[2]), Number(parts[3]));
			norms.push(nx, ny, nz);
		} else if (head === "f" && parts.length >= 4) {
			const vertexCount = verts.length / 3;
			const normalCount = norms.length / 3;
			const faceVerts: Array<{ v: number; n: number }> = [];
			for (let i = 1; i < parts.length; i++) {
				const seg = parts[i]!.split("/");
				const vIdx = resolveObjIndex(seg[0] ?? "", vertexCount);
				if (vIdx < 0) continue;
				const nIdx = seg.length >= 3 && seg[2] ? resolveObjIndex(seg[2], normalCount) : -1;
				faceVerts.push({ v: vIdx, n: nIdx });
				if (faceVerts.length > maxTriangles + 2) {
					throw new MeshSizeLimitError(`Mesh exceeds the ${maxTriangles.toLocaleString()} triangle limit.`);
				}
			}
			if (faceVerts.length < 3) continue;
			checkTriangleBudget(triCount + (faceVerts.length - 2), maxTriangles, maxVertices);
			for (let i = 1; i < faceVerts.length - 1; i++) {
				triCount++;
				checkTriangleBudget(triCount, maxTriangles, maxVertices);
				const a = faceVerts[0]!, b = faceVerts[i]!, c = faceVerts[i + 1]!;
				const ax = verts[a.v * 3]!, ay = verts[a.v * 3 + 1]!, az = verts[a.v * 3 + 2]!;
				const bx = verts[b.v * 3]!, by = verts[b.v * 3 + 1]!, bz = verts[b.v * 3 + 2]!;
				const cx = verts[c.v * 3]!, cy = verts[c.v * 3 + 1]!, cz = verts[c.v * 3 + 2]!;
				positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
				if (a.n >= 0 && b.n >= 0 && c.n >= 0) {
					normals.push(
						norms[a.n * 3]!, norms[a.n * 3 + 1]!, norms[a.n * 3 + 2]!,
						norms[b.n * 3]!, norms[b.n * 3 + 1]!, norms[b.n * 3 + 2]!,
						norms[c.n * 3]!, norms[c.n * 3 + 1]!, norms[c.n * 3 + 2]!,
					);
				} else {
					const fn = faceNormal(ax, ay, az, bx, by, bz, cx, cy, cz);
					normals.push(fn[0], fn[1], fn[2], fn[0], fn[1], fn[2], fn[0], fn[1], fn[2]);
				}
				if (hasColors) {
					colors.push(
						vColors[a.v * 3]!, vColors[a.v * 3 + 1]!, vColors[a.v * 3 + 2]!,
						vColors[b.v * 3]!, vColors[b.v * 3 + 1]!, vColors[b.v * 3 + 2]!,
						vColors[c.v * 3]!, vColors[c.v * 3 + 1]!, vColors[c.v * 3 + 2]!,
					);
				}
			}
		}
	}
	return finalizeGeometry("obj", new Float32Array(positions), new Float32Array(normals), hasColors ? new Float32Array(colors) : undefined);
}

interface PlyScalarProp {
	kind: "scalar";
	name: string;
	type: string;
	size: number;
}
interface PlyListProp {
	kind: "list";
	name: string;
	countType: string;
	countSize: number;
	itemType: string;
	itemSize: number;
}
type PlyProp = PlyScalarProp | PlyListProp;
interface PlyElement {
	name: string;
	count: number;
	properties: PlyProp[];
}

const PLY_TYPE_SIZE = new Map<string, number>([
	["char", 1], ["int8", 1],
	["uchar", 1], ["uint8", 1],
	["short", 2], ["int16", 2],
	["ushort", 2], ["uint16", 2],
	["int", 4], ["int32", 4],
	["uint", 4], ["uint32", 4],
	["float", 4], ["float32", 4],
	["double", 8], ["float64", 8],
]);

function readPlyScalar(view: DataView, offset: number, type: string): number {
	switch (type) {
		case "char": case "int8": return view.getInt8(offset);
		case "uchar": case "uint8": return view.getUint8(offset);
		case "short": case "int16": return view.getInt16(offset, true);
		case "ushort": case "uint16": return view.getUint16(offset, true);
		case "int": case "int32": return view.getInt32(offset, true);
		case "uint": case "uint32": return view.getUint32(offset, true);
		case "float": case "float32": return view.getFloat32(offset, true);
		case "double": case "float64": return view.getFloat64(offset, true);
		default: throw new UnsupportedMeshError(`Unsupported PLY property type: ${type}`);
	}
}

function isPlyIntType(type: string): boolean {
	return type !== "float" && type !== "float32" && type !== "double" && type !== "float64";
}

function findPlyHeaderEnd(bytes: Uint8Array): number {
	const limit = Math.min(bytes.byteLength, MAX_PLY_HEADER_BYTES);
	const marker = "end_header";
	for (let i = 0; i <= limit - marker.length; i++) {
		let match = true;
		for (let j = 0; j < marker.length; j++) {
			if (bytes[i + j] !== marker.charCodeAt(j)) { match = false; break; }
		}
		if (!match) continue;
		const after = i + marker.length;
		if (bytes[after] === 0x0a) return after + 1;
		if (bytes[after] === 0x0d && bytes[after + 1] === 0x0a) return after + 2;
	}
	return -1;
}

/** Parse ASCII or binary little-endian PLY meshes. */
export function parsePly(bytes: Uint8Array, limits?: MeshLimits): MeshGeometry {
	const { maxTriangles, maxVertices } = limitsOf(limits);
	const bodyOffset = findPlyHeaderEnd(bytes);
	if (bodyOffset < 0) throw new MeshParseError("Missing PLY end_header.");
	const headerText = new TextDecoder().decode(bytes.subarray(0, bodyOffset));
	const headerLines = headerText.split(/\r?\n/);
	if (headerLines[0]?.trim() !== "ply") throw new MeshParseError("Invalid PLY signature.");

	let format: "ascii" | "binary_little_endian" | null = null;
	const elements: PlyElement[] = [];
	let current: PlyElement | null = null;
	for (const raw of headerLines.slice(1)) {
		const line = raw.trim();
		if (!line || line.startsWith("comment") || line.startsWith("obj_info")) continue;
		if (line === "end_header") break;
		const parts = line.split(/\s+/);
		if (parts[0] === "format") {
			if (parts[1] === "ascii") format = "ascii";
			else if (parts[1] === "binary_little_endian") format = "binary_little_endian";
			else throw new UnsupportedMeshError(`Unsupported PLY format: ${parts[1] ?? "unknown"}`);
		} else if (parts[0] === "element" && parts.length >= 3) {
			const count = Number.parseInt(parts[2]!, 10);
			if (!Number.isSafeInteger(count) || count < 0) throw new MeshParseError("Invalid PLY element count.");
			current = { name: parts[1]!, count, properties: [] };
			elements.push(current);
		} else if (parts[0] === "property" && current) {
			if (parts[1] === "list" && parts.length >= 5) {
				const countType = parts[2]!, itemType = parts[3]!, name = parts[4]!;
				const countSize = PLY_TYPE_SIZE.get(countType), itemSize = PLY_TYPE_SIZE.get(itemType);
				if (!countSize || !itemSize) throw new UnsupportedMeshError("Unsupported PLY list type.");
				current.properties.push({ kind: "list", name, countType, countSize, itemType, itemSize });
			} else if (parts.length >= 3) {
				const type = parts[1]!, name = parts[2]!;
				const size = PLY_TYPE_SIZE.get(type);
				if (!size) throw new UnsupportedMeshError(`Unsupported PLY property type: ${type}`);
				current.properties.push({ kind: "scalar", name, type, size });
			}
		}
	}
	if (!format) throw new MeshParseError("Missing PLY format line.");

	const vertexEl = elements.find(el => el.name === "vertex");
	const faceEl = elements.find(el => el.name === "face");
	if (!vertexEl || !faceEl) throw new MeshParseError("PLY mesh is missing vertex or face elements.");
	if (vertexEl.count > maxVertices) {
		throw new MeshSizeLimitError(`Mesh exceeds the ${maxVertices.toLocaleString()} vertex limit.`);
	}
	if (faceEl.count > maxTriangles) {
		throw new MeshSizeLimitError(`Mesh exceeds the ${maxTriangles.toLocaleString()} triangle limit.`);
	}

	const vx = vertexEl.count;
	const verts = new Float32Array(vx * 3);
	const vNorms = new Float32Array(vx * 3);
	const vCols = new Float32Array(vx * 3);
	const propIndex = (el: PlyElement, names: readonly string[]) => el.properties.findIndex(p => names.includes(p.name));
	const ix = propIndex(vertexEl, ["x"]), iy = propIndex(vertexEl, ["y"]), iz = propIndex(vertexEl, ["z"]);
	const inx = propIndex(vertexEl, ["nx"]), iny = propIndex(vertexEl, ["ny"]), inz = propIndex(vertexEl, ["nz"]);
	const ir = propIndex(vertexEl, ["red", "r"]), ig = propIndex(vertexEl, ["green", "g"]), ib = propIndex(vertexEl, ["blue", "b"]);
	const hasNormals = inx >= 0 && iny >= 0 && inz >= 0;
	const hasColors = ir >= 0 && ig >= 0 && ib >= 0;
	if (ix < 0 || iy < 0 || iz < 0) throw new MeshParseError("PLY vertex element is missing x/y/z.");
	const faceListIdx = faceEl.properties.findIndex(p => p.kind === "list" && (p.name === "vertex_indices" || p.name === "vertex_index"));
	if (faceListIdx < 0) throw new MeshParseError("PLY face element is missing vertex_indices list.");

	const positions: number[] = [];
	const normals: number[] = [];
	const colors: number[] = [];
	let triCount = 0;
	const pushFace = (indices: number[]) => {
		if (indices.length < 3) return;
		for (let i = 1; i < indices.length - 1; i++) {
			triCount++;
			checkTriangleBudget(triCount, maxTriangles, maxVertices);
			const a = indices[0]!, b = indices[i]!, c = indices[i + 1]!;
			if (a < 0 || b < 0 || c < 0 || a >= vx || b >= vx || c >= vx) throw new MeshParseError("PLY face index out of range.");
			const ax = verts[a * 3]!, ay = verts[a * 3 + 1]!, az = verts[a * 3 + 2]!;
			const bx = verts[b * 3]!, by = verts[b * 3 + 1]!, bz = verts[b * 3 + 2]!;
			const cx = verts[c * 3]!, cy = verts[c * 3 + 1]!, cz = verts[c * 3 + 2]!;
			positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
			if (hasNormals) {
				const na = normalize3(vNorms[a * 3]!, vNorms[a * 3 + 1]!, vNorms[a * 3 + 2]!);
				const nb = normalize3(vNorms[b * 3]!, vNorms[b * 3 + 1]!, vNorms[b * 3 + 2]!);
				const nc = normalize3(vNorms[c * 3]!, vNorms[c * 3 + 1]!, vNorms[c * 3 + 2]!);
				normals.push(na[0], na[1], na[2], nb[0], nb[1], nb[2], nc[0], nc[1], nc[2]);
			} else {
				const fn = faceNormal(ax, ay, az, bx, by, bz, cx, cy, cz);
				normals.push(fn[0], fn[1], fn[2], fn[0], fn[1], fn[2], fn[0], fn[1], fn[2]);
			}
			if (hasColors) {
				colors.push(
					vCols[a * 3]!, vCols[a * 3 + 1]!, vCols[a * 3 + 2]!,
					vCols[b * 3]!, vCols[b * 3 + 1]!, vCols[b * 3 + 2]!,
					vCols[c * 3]!, vCols[c * 3 + 1]!, vCols[c * 3 + 2]!,
				);
			}
		}
	};

	if (format === "ascii") {
		const lines = new TextDecoder().decode(bytes.subarray(bodyOffset)).split(/\r?\n/);
		let cursor = 0;
		const nextLine = () => {
			while (cursor < lines.length) {
				const line = lines[cursor++]!.trim();
				if (line) return line;
			}
			return null;
		};
		for (const el of elements) {
			for (let r = 0; r < el.count; r++) {
				const line = nextLine();
				if (line === null) throw new MeshParseError("Unexpected end of ASCII PLY body.");
				if (el === vertexEl) {
					const vals = line.split(/\s+/).map(Number);
					verts[r * 3] = vals[ix] ?? 0;
					verts[r * 3 + 1] = vals[iy] ?? 0;
					verts[r * 3 + 2] = vals[iz] ?? 0;
					if (hasNormals) {
						vNorms[r * 3] = vals[inx] ?? 0;
						vNorms[r * 3 + 1] = vals[iny] ?? 0;
						vNorms[r * 3 + 2] = vals[inz] ?? 0;
					}
					if (hasColors) {
						const pr = el.properties[ir]!, pg = el.properties[ig]!, pb = el.properties[ib]!;
						vCols[r * 3] = Math.min(1, Math.max(0, (vals[ir] ?? 0) / (pr.kind === "scalar" && isPlyIntType(pr.type) ? 255 : 1)));
						vCols[r * 3 + 1] = Math.min(1, Math.max(0, (vals[ig] ?? 0) / (pg.kind === "scalar" && isPlyIntType(pg.type) ? 255 : 1)));
						vCols[r * 3 + 2] = Math.min(1, Math.max(0, (vals[ib] ?? 0) / (pb.kind === "scalar" && isPlyIntType(pb.type) ? 255 : 1)));
					}
				} else if (el === faceEl) {
					const tokens = line.split(/\s+/);
					let t = 0;
					for (let p = 0; p < el.properties.length; p++) {
						const prop = el.properties[p]!;
						if (prop.kind === "list") {
							const len = Number.parseInt(tokens[t++] ?? "0", 10);
							if (!Number.isSafeInteger(len) || len < 0 || t + len > tokens.length) {
								throw new MeshParseError("Invalid ASCII PLY list length.");
							}
							if (p === faceListIdx && len > maxTriangles + 2) {
								throw new MeshSizeLimitError(`Mesh exceeds the ${maxTriangles.toLocaleString()} triangle limit.`);
							}
							if (p === faceListIdx) {
								const idxs: number[] = [];
								for (let k = 0; k < len; k++) idxs.push(Number.parseInt(tokens[t++] ?? "-1", 10));
								pushFace(idxs);
							} else {
								t += len;
							}
						} else {
							t++;
						}
					}
				}
			}
		}
	} else {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		let offset = bodyOffset;
		const ensure = (n: number) => {
			if (offset + n > bytes.byteLength) throw new MeshParseError("Unexpected end of binary PLY body.");
		};
		for (const el of elements) {
			if (el.properties.length === 0) {
				if (el.count > maxVertices) throw new MeshSizeLimitError("PLY element count exceeds inline preview limit.");
				continue;
			}
			for (let r = 0; r < el.count; r++) {
				for (let p = 0; p < el.properties.length; p++) {
					const prop = el.properties[p]!;
					if (prop.kind === "list") {
						ensure(prop.countSize);
						const len = readPlyScalar(view, offset, prop.countType);
						offset += prop.countSize;
						if (!Number.isSafeInteger(len) || len < 0) throw new MeshParseError("Invalid PLY list length.");
						ensure(len * prop.itemSize);
						if (el === faceEl && p === faceListIdx) {
							if (len > maxTriangles + 2) {
								throw new MeshSizeLimitError(`Mesh exceeds the ${maxTriangles.toLocaleString()} triangle limit.`);
							}
							const idxs: number[] = [];
							for (let k = 0; k < len; k++) {
								idxs.push(readPlyScalar(view, offset + k * prop.itemSize, prop.itemType));
							}
							pushFace(idxs);
						}
						offset += len * prop.itemSize;
					} else {
						ensure(prop.size);
						const value = readPlyScalar(view, offset, prop.type);
						offset += prop.size;
						if (el === vertexEl) {
							if (p === ix) verts[r * 3] = value;
							else if (p === iy) verts[r * 3 + 1] = value;
							else if (p === iz) verts[r * 3 + 2] = value;
							else if (p === inx) vNorms[r * 3] = value;
							else if (p === iny) vNorms[r * 3 + 1] = value;
							else if (p === inz) vNorms[r * 3 + 2] = value;
							else if (p === ir) vCols[r * 3] = Math.min(1, Math.max(0, value / (isPlyIntType(prop.type) ? 255 : 1)));
							else if (p === ig) vCols[r * 3 + 1] = Math.min(1, Math.max(0, value / (isPlyIntType(prop.type) ? 255 : 1)));
							else if (p === ib) vCols[r * 3 + 2] = Math.min(1, Math.max(0, value / (isPlyIntType(prop.type) ? 255 : 1)));
						}
					}
				}
			}
		}
	}
	return finalizeGeometry("ply", new Float32Array(positions), new Float32Array(normals), hasColors ? new Float32Array(colors) : undefined);
}

// ── glTF / GLB ──────────────────────────────────────────────────────────────────────────────────

interface GltfBuffer { byteLength?: number; uri?: string }
interface GltfBufferView { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number }
interface GltfAccessor {
	bufferView?: number;
	byteOffset?: number;
	componentType: number;
	normalized?: boolean;
	count: number;
	type: string;
	sparse?: unknown;
}
interface GltfPrimitive {
	attributes?: Record<string, number>;
	indices?: number;
	mode?: number;
}
interface GltfMesh { primitives?: GltfPrimitive[] }
interface GltfNode {
	mesh?: number;
	children?: number[];
	matrix?: number[];
	translation?: number[];
	rotation?: number[];
	scale?: number[];
}
interface GltfDoc {
	asset?: { version?: string };
	scene?: number;
	scenes?: Array<{ nodes?: number[] }>;
	nodes?: GltfNode[];
	meshes?: GltfMesh[];
	accessors?: GltfAccessor[];
	bufferViews?: GltfBufferView[];
	buffers?: GltfBuffer[];
}

const GLTF_TYPE_COMPONENTS = new Map<string, number>([["SCALAR", 1], ["VEC2", 2], ["VEC3", 3], ["VEC4", 4], ["MAT2", 4], ["MAT3", 9], ["MAT4", 16]]);
const GLTF_COMPONENT_BYTES = new Map<number, number>([[5120, 1], [5121, 1], [5122, 2], [5123, 2], [5125, 4], [5126, 4]]);

interface DecodedAccessor {
	values: Float32Array | Uint32Array;
	count: number;
	components: number;
}

function decodeBase64DataUri(uri: string, maxBytes: number): Uint8Array {
	const match = /^data:[^,]*;base64,/i.exec(uri);
	if (!match) {
		throw new UnsupportedMeshError("This glTF file references external files that inline preview cannot load.", "external");
	}
	const payload = uri.slice(match[0].length).replace(/\s+/g, "");
	const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
	const estimated = Math.floor((payload.length * 3) / 4) - padding;
	if (estimated > maxBytes) {
		throw new MeshSizeLimitError(`Embedded glTF buffer exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
	}
	const binary = atob(payload);
	if (binary.length > maxBytes) {
		throw new MeshSizeLimitError(`Embedded glTF buffer exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
	}
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

function mat4Identity(): Float32Array {
	const m = new Float32Array(16);
	m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;
	return m;
}

function mat4Mul(a: ArrayLike<number>, b: ArrayLike<number>): Float32Array {
	const out = new Float32Array(16);
	for (let col = 0; col < 4; col++) {
		for (let row = 0; row < 4; row++) {
			out[col * 4 + row] =
				(a[row] ?? 0) * (b[col * 4] ?? 0) +
				(a[4 + row] ?? 0) * (b[col * 4 + 1] ?? 0) +
				(a[8 + row] ?? 0) * (b[col * 4 + 2] ?? 0) +
				(a[12 + row] ?? 0) * (b[col * 4 + 3] ?? 0);
		}
	}
	return out;
}

function nodeLocalMatrix(node: GltfNode): Float32Array {
	if (Array.isArray(node.matrix) && node.matrix.length === 16) {
		return Float32Array.from(node.matrix);
	}
	const [tx = 0, ty = 0, tz = 0] = node.translation ?? [];
	const [qx = 0, qy = 0, qz = 0, qw = 1] = node.rotation ?? [];
	const [sx = 1, sy = 1, sz = 1] = node.scale ?? [];
	const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
	const xx = qx * x2, xy = qx * y2, xz = qx * z2;
	const yy = qy * y2, yz = qy * z2, zz = qz * z2;
	const wx = qw * x2, wy = qw * y2, wz = qw * z2;
	const out = new Float32Array(16);
	out[0] = (1 - (yy + zz)) * sx;
	out[1] = (xy + wz) * sx;
	out[2] = (xz - wy) * sx;
	out[4] = (xy - wz) * sy;
	out[5] = (1 - (xx + zz)) * sy;
	out[6] = (yz + wx) * sy;
	out[8] = (xz + wy) * sz;
	out[9] = (yz - wx) * sz;
	out[10] = (1 - (xx + yy)) * sz;
	out[12] = tx;
	out[13] = ty;
	out[14] = tz;
	out[15] = 1;
	return out;
}

function normalMatrix3(m: Float32Array): [number, number, number, number, number, number, number, number, number] {
	const a00 = m[0]!, a01 = m[1]!, a02 = m[2]!;
	const a10 = m[4]!, a11 = m[5]!, a12 = m[6]!;
	const a20 = m[8]!, a21 = m[9]!, a22 = m[10]!;
	const b01 = a22 * a11 - a12 * a21;
	const b11 = -a22 * a10 + a12 * a20;
	const b21 = a21 * a10 - a11 * a20;
	const det = a00 * b01 + a01 * b11 + a02 * b21;
	if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
		return [a00, a01, a02, a10, a11, a12, a20, a21, a22];
	}
	const inv = 1 / det;
	return [
		b01 * inv, b11 * inv, b21 * inv,
		(-a22 * a01 + a02 * a21) * inv, (a22 * a00 - a02 * a20) * inv, (-a21 * a00 + a01 * a20) * inv,
		(a12 * a01 - a02 * a11) * inv, (-a12 * a00 + a02 * a10) * inv, (a11 * a00 - a01 * a10) * inv,
	];
}

function transformPoint(m: Float32Array, x: number, y: number, z: number): [number, number, number] {
	return [
		m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
		m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
		m[2]! * x + m[6]! * y + m[10]! * z + m[14]!,
	];
}

function readGltfComponent(view: DataView, offset: number, componentType: number, normalized: boolean): number {
	switch (componentType) {
		case 5120: { const v = view.getInt8(offset); return normalized ? Math.max(-1, v / 127) : v; }
		case 5121: { const v = view.getUint8(offset); return normalized ? v / 255 : v; }
		case 5122: { const v = view.getInt16(offset, true); return normalized ? Math.max(-1, v / 32767) : v; }
		case 5123: { const v = view.getUint16(offset, true); return normalized ? v / 65535 : v; }
		case 5125: return view.getUint32(offset, true);
		case 5126: return view.getFloat32(offset, true);
		default: throw new UnsupportedMeshError(`Unsupported glTF component type: ${componentType}`);
	}
}

function parseGltfDocument(format: "glb" | "gltf", doc: GltfDoc, binChunk: Uint8Array | null, limits?: MeshLimits): MeshGeometry {
	const { maxTriangles, maxVertices, maxDecompressedBytes } = limitsOf(limits);
	const version = doc.asset?.version;
	if (!version?.startsWith("2")) throw new UnsupportedMeshError("Only glTF 2.0 files are supported.");

	let totalEmbedded = binChunk?.byteLength ?? 0;
	const buffers: Uint8Array[] = (doc.buffers ?? []).map((buf, index) => {
		if (buf.uri === undefined) {
			if (index === 0 && binChunk) return binChunk;
			throw new MeshParseError(`Missing embedded glTF buffer ${index}.`);
		}
		if (!buf.uri.startsWith("data:")) {
			throw new UnsupportedMeshError("This glTF file references external files that inline preview cannot load.", "external");
		}
		const decoded = decodeBase64DataUri(buf.uri, maxDecompressedBytes - totalEmbedded);
		totalEmbedded += decoded.byteLength;
		if (totalEmbedded > maxDecompressedBytes) {
			throw new MeshSizeLimitError("Embedded glTF buffers exceed the inline preview size limit.");
		}
		return decoded;
	});

	const accessorCache = new Map<number, DecodedAccessor>();
	const stats: MeshStats = { accessorDecodes: 0 };
	let totalDecodedBytes = 0;
	let totalPositionVertices = 0;

	const decodeAccessor = (index: number, asIndices: boolean, role: "position" | "indices" | "other" = "other"): DecodedAccessor => {
		const cached = accessorCache.get(index);
		if (cached) return cached;
		const accessor = doc.accessors?.[index];
		if (!accessor) throw new MeshParseError(`Missing glTF accessor ${index}.`);
		if (accessor.sparse) throw new UnsupportedMeshError("Sparse glTF accessors are not supported in inline preview.");
		if (accessor.bufferView === undefined) throw new MeshParseError(`glTF accessor ${index} has no bufferView.`);
		const viewDef = doc.bufferViews?.[accessor.bufferView];
		if (!viewDef) throw new MeshParseError(`Missing glTF bufferView ${accessor.bufferView}.`);
		const buffer = buffers[viewDef.buffer];
		if (!buffer) throw new MeshParseError(`Missing glTF buffer ${viewDef.buffer}.`);
		const components = GLTF_TYPE_COMPONENTS.get(accessor.type);
		const compBytes = GLTF_COMPONENT_BYTES.get(accessor.componentType);
		if (!components || !compBytes) throw new UnsupportedMeshError(`Unsupported glTF accessor type: ${accessor.type}`);
		if (!Number.isSafeInteger(accessor.count) || accessor.count < 0) throw new MeshParseError("Invalid glTF accessor count.");
		if (asIndices) {
			if (components !== 1) throw new MeshParseError("glTF indices accessor must be SCALAR.");
			if (accessor.count > maxTriangles * 3) {
				throw new MeshSizeLimitError(`Mesh exceeds the ${maxTriangles.toLocaleString()} triangle limit.`);
			}
		} else {
			if (accessor.count > maxVertices) {
				throw new MeshSizeLimitError(`Mesh exceeds the ${maxVertices.toLocaleString()} vertex limit.`);
			}
			if (role === "position") {
				totalPositionVertices += accessor.count;
				if (totalPositionVertices > maxVertices) {
					throw new MeshSizeLimitError(`Mesh exceeds the ${maxVertices.toLocaleString()} vertex limit.`);
				}
			}
		}
		const decodedBytes = accessor.count * components * 4;
		totalDecodedBytes += decodedBytes;
		if (totalDecodedBytes > maxDecompressedBytes) {
			throw new MeshSizeLimitError("Decoded glTF accessors exceed the inline preview size limit.");
		}
		const elemBytes = compBytes * components;
		const stride = viewDef.byteStride ?? elemBytes;
		if (!Number.isSafeInteger(stride) || stride < elemBytes || stride > 255) throw new MeshParseError("Invalid glTF bufferView byteStride.");
		const viewOffset = viewDef.byteOffset ?? 0;
		const accOffset = accessor.byteOffset ?? 0;
		if (
			!Number.isSafeInteger(viewDef.byteLength) || viewDef.byteLength < 0 ||
			!Number.isSafeInteger(viewOffset) || viewOffset < 0 ||
			!Number.isSafeInteger(accOffset) || accOffset < 0 ||
			viewOffset + viewDef.byteLength > buffer.byteLength
		) {
			throw new MeshParseError("glTF bufferView out of bounds.");
		}
		if (accessor.count > 0 && accOffset + (accessor.count - 1) * stride + elemBytes > viewDef.byteLength) {
			throw new MeshParseError("glTF accessor out of bounds.");
		}
		const dataView = new DataView(buffer.buffer, buffer.byteOffset + viewOffset, viewDef.byteLength);
		stats.accessorDecodes++;
		const values = asIndices ? new Uint32Array(accessor.count * components) : new Float32Array(accessor.count * components);
		const normalized = accessor.normalized === true;
		for (let i = 0; i < accessor.count; i++) {
			const base = accOffset + i * stride;
			for (let c = 0; c < components; c++) {
				values[i * components + c] = readGltfComponent(dataView, base + c * compBytes, accessor.componentType, !asIndices && normalized);
			}
		}
		const decoded: DecodedAccessor = { values, count: accessor.count, components };
		accessorCache.set(index, decoded);
		return decoded;
	};

	const positions: number[] = [];
	const normals: number[] = [];
	const colors: number[] = [];
	let hasAnyColor = false;
	let totalTriangles = 0;
	let nodeVisits = 0;
	const visited = new Set<number>();

	const emitMesh = (meshIndex: number, world: Float32Array) => {
		const mesh = doc.meshes?.[meshIndex];
		if (!mesh?.primitives) return;
		const nm = normalMatrix3(world);
		for (const prim of mesh.primitives) {
			const mode = prim.mode ?? 4;
			if (mode !== 4 && mode !== 5 && mode !== 6) continue;
			const posIdx = prim.attributes?.POSITION;
			if (posIdx === undefined) continue;
			const pos = decodeAccessor(posIdx, false, "position");
			if (pos.components !== 3) throw new MeshParseError("glTF POSITION accessor must be VEC3.");
			const normIdx = prim.attributes?.NORMAL;
			const norm = normIdx !== undefined ? decodeAccessor(normIdx, false, "other") : null;
			const colIdx = prim.attributes?.COLOR_0;
			const col = colIdx !== undefined ? decodeAccessor(colIdx, false, "other") : null;
			if (col) hasAnyColor = true;
			const indices = prim.indices !== undefined ? decodeAccessor(prim.indices, true, "indices") : null;
			const indexCount = indices ? indices.count : pos.count;
			const primTriangles = mode === 4 ? Math.floor(indexCount / 3) : Math.max(0, indexCount - 2);
			checkTriangleBudget(totalTriangles + primTriangles, maxTriangles, maxVertices);
			const getIndex = (k: number) => (indices ? indices.values[k]! : k);
			for (let t = 0; t < primTriangles; t++) {
				let i0: number, i1: number, i2: number;
				if (mode === 4) { i0 = getIndex(t * 3); i1 = getIndex(t * 3 + 1); i2 = getIndex(t * 3 + 2); }
				else if (mode === 5) {
					if ((t & 1) === 0) { i0 = getIndex(t); i1 = getIndex(t + 1); i2 = getIndex(t + 2); }
					else { i0 = getIndex(t + 1); i1 = getIndex(t); i2 = getIndex(t + 2); }
				} else {
					i0 = getIndex(0); i1 = getIndex(t + 1); i2 = getIndex(t + 2);
				}
				if (i0 >= pos.count || i1 >= pos.count || i2 >= pos.count) throw new MeshParseError("glTF index out of bounds.");
				const p0 = transformPoint(world, pos.values[i0 * 3]!, pos.values[i0 * 3 + 1]!, pos.values[i0 * 3 + 2]!);
				const p1 = transformPoint(world, pos.values[i1 * 3]!, pos.values[i1 * 3 + 1]!, pos.values[i1 * 3 + 2]!);
				const p2 = transformPoint(world, pos.values[i2 * 3]!, pos.values[i2 * 3 + 1]!, pos.values[i2 * 3 + 2]!);
				positions.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]);
				if (norm && i0 < norm.count && i1 < norm.count && i2 < norm.count) {
					for (const vi of [i0, i1, i2]) {
						const nx = norm.values[vi * 3]!, ny = norm.values[vi * 3 + 1]!, nz = norm.values[vi * 3 + 2]!;
						const [tx, ty, tz] = normalize3(
							nm[0] * nx + nm[3] * ny + nm[6] * nz,
							nm[1] * nx + nm[4] * ny + nm[7] * nz,
							nm[2] * nx + nm[5] * ny + nm[8] * nz,
						);
						normals.push(tx, ty, tz);
					}
				} else {
					const fn = faceNormal(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]);
					normals.push(fn[0], fn[1], fn[2], fn[0], fn[1], fn[2], fn[0], fn[1], fn[2]);
				}
				if (col && i0 < col.count && i1 < col.count && i2 < col.count) {
					for (const vi of [i0, i1, i2]) {
						colors.push(
							Math.min(1, Math.max(0, col.values[vi * col.components]!)),
							Math.min(1, Math.max(0, col.values[vi * col.components + 1]!)),
							Math.min(1, Math.max(0, col.values[vi * col.components + 2]!)),
						);
					}
				} else if (hasAnyColor) {
					colors.push(0.75, 0.78, 0.8, 0.75, 0.78, 0.8, 0.75, 0.78, 0.8);
				}
				totalTriangles++;
			}
		}
	};

	const walkNode = (nodeIndex: number, parent: Float32Array, depth: number) => {
		if (++nodeVisits > MAX_GLTF_NODE_VISITS) throw new MeshSizeLimitError("glTF scene exceeds node visit limit.");
		if (depth > MAX_GLTF_NODE_DEPTH) throw new MeshParseError("glTF node hierarchy exceeds depth limit.");
		if (visited.has(nodeIndex)) throw new MeshParseError("Cyclic glTF node hierarchy.");
		const node = doc.nodes?.[nodeIndex];
		if (!node) return;
		visited.add(nodeIndex);
		const world = mat4Mul(parent, nodeLocalMatrix(node));
		if (node.mesh !== undefined) emitMesh(node.mesh, world);
		for (const child of node.children ?? []) walkNode(child, world, depth + 1);
		visited.delete(nodeIndex);
	};

	const identity = mat4Identity();
	const scene = doc.scenes?.[doc.scene ?? 0];
	if (scene?.nodes && scene.nodes.length > 0) {
		for (const root of scene.nodes) walkNode(root, identity, 0);
	} else if (doc.meshes && doc.meshes.length > 0) {
		for (let i = 0; i < doc.meshes.length; i++) emitMesh(i, identity);
	}

	let finalColors: Float32Array | undefined;
	if (hasAnyColor) {
		const expected = positions.length;
		finalColors = new Float32Array(expected);
		finalColors.fill(0.78);
		// Colors were pushed aligned once encountered; backfill earlier primitives if mixed.
		if (colors.length < expected) finalColors.set(colors, expected - colors.length);
		else finalColors.set(colors.slice(0, expected), 0);
	}
	return finalizeGeometry(format, new Float32Array(positions), new Float32Array(normals), finalColors, stats);
}

/** Parse binary GLB (glTF 2.0 container). */
export function parseGlb(bytes: Uint8Array, limits?: MeshLimits): MeshGeometry {
	if (bytes.byteLength < 12) throw new MeshParseError("GLB header is truncated.");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const magic = view.getUint32(0, true);
	if (magic !== 0x46546c67) throw new MeshParseError("Invalid GLB magic.");
	const version = view.getUint32(4, true);
	if (version !== 2) throw new UnsupportedMeshError(`Unsupported GLB version: ${version}`);
	const totalLength = view.getUint32(8, true);
	if (totalLength < 12 || totalLength > bytes.byteLength) throw new MeshParseError("GLB length exceeds buffer.");

	let offset = 12;
	let doc: GltfDoc | null = null;
	let binChunk: Uint8Array | null = null;
	while (offset + 8 <= totalLength) {
		const chunkLength = view.getUint32(offset, true);
		const chunkType = view.getUint32(offset + 4, true);
		offset += 8;
		if (offset + chunkLength > totalLength) throw new MeshParseError("GLB chunk exceeds container.");
		const chunk = bytes.subarray(offset, offset + chunkLength);
		if (chunkType === 0x4e4f534a && !doc) {
			doc = JSON.parse(new TextDecoder().decode(chunk)) as GltfDoc;
		} else if (chunkType === 0x004e4942 && !binChunk) {
			binChunk = chunk;
		}
		offset += chunkLength;
	}
	if (!doc) throw new MeshParseError("GLB is missing its JSON chunk.");
	return parseGltfDocument("glb", doc, binChunk, limits);
}

/** Parse embedded/data-URI glTF 2.0 JSON. */
export function parseGltf(bytes: Uint8Array, limits?: MeshLimits): MeshGeometry {
	let doc: GltfDoc;
	try {
		doc = JSON.parse(new TextDecoder().decode(bytes)) as GltfDoc;
	} catch {
		throw new MeshParseError("Invalid glTF JSON.");
	}
	return parseGltfDocument("gltf", doc, null, limits);
}

export async function parseMeshBytes(bytes: Uint8Array, pathOrName: string, limits?: MeshLimits, signal?: AbortSignal): Promise<MeshGeometry> {
	const info = meshFormatInfo(pathOrName);
	if (!info) throw new UnsupportedMeshError("This 3D format is not supported for inline preview.");
	if (!info.native) throw new UnsupportedMeshError(`Inline preview does not support ${info.ext.toUpperCase()} files.`);
	const { maxDecompressedBytes } = limitsOf(limits);
	const payload = info.gzipped || isGzipMagic(bytes) ? await decompressGzipBounded(bytes, maxDecompressedBytes, signal) : bytes;
	switch (info.ext) {
		case "stl": return parseStl(payload, limits);
		case "obj": return parseObj(payload, limits);
		case "ply": return parsePly(payload, limits);
		case "glb": return parseGlb(payload, limits);
		case "gltf": return parseGltf(payload, limits);
		default: throw new UnsupportedMeshError(`Inline preview does not support ${info.ext.toUpperCase()} files.`);
	}
}

// ── Camera math & shaders ───────────────────────────────────────────────────────────────────────

function orbitCameraMatrix(center: [number, number, number], radius: number, orbit: OrbitState, aspect: number): {
	mvp: Float32Array;
	eye: [number, number, number];
} {
	const fov = Math.PI / 4;
	const safeAspect = Math.max(aspect, 0.2);
	const halfV = fov * 0.5;
	const halfH = Math.atan(Math.tan(halfV) * safeAspect);
	const fitDist = Math.max(radius / Math.sin(halfV), radius / Math.sin(halfH)) * 1.15;
	const dist = Math.max(radius * 0.4, fitDist / Math.min(8, Math.max(0.25, orbit.zoom)));
	const cp = Math.cos(orbit.pitch);
	const eye: [number, number, number] = [
		center[0] + dist * cp * Math.sin(orbit.yaw),
		center[1] + dist * Math.sin(orbit.pitch),
		center[2] + dist * cp * Math.cos(orbit.yaw),
	];
	let zx = eye[0] - center[0], zy = eye[1] - center[1], zz = eye[2] - center[2];
	const zLen = Math.hypot(zx, zy, zz) || 1;
	zx /= zLen; zy /= zLen; zz /= zLen;
	let xx = zz, xy = 0, xz = -zx;
	const xLen = Math.hypot(xx, xy, xz) || 1;
	xx /= xLen; xy /= xLen; xz /= xLen;
	const yx = zy * xz - zz * xy;
	const yy = zz * xx - zx * xz;
	const yz = zx * xy - zy * xx;
	const view = new Float32Array([
		xx, yx, zx, 0,
		xy, yy, zy, 0,
		xz, yz, zz, 0,
		-(xx * eye[0] + xy * eye[1] + xz * eye[2]),
		-(yx * eye[0] + yy * eye[1] + yz * eye[2]),
		-(zx * eye[0] + zy * eye[1] + zz * eye[2]),
		1,
	]);
	const near = Math.max(radius * 0.01, dist - radius * 3.5);
	const far = dist + radius * 4;
	const f = 1 / Math.tan(fov * 0.5);
	const nf = 1 / (near - far);
	const proj = new Float32Array([
		f / Math.max(0.1, aspect), 0, 0, 0,
		0, f, 0, 0,
		0, 0, (far + near) * nf, -1,
		0, 0, 2 * far * near * nf, 0,
	]);
	return { mvp: mat4Mul(proj, view), eye };
}

const VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec3 aColor;
uniform mat4 uMvp;
uniform float uUseColor;
out vec3 vNormal;
out vec3 vWorldPos;
out vec3 vColor;
void main() {
	vWorldPos = aPosition;
	vNormal = aNormal;
	vColor = mix(vec3(0.68, 0.76, 0.80), aColor, uUseColor);
	gl_Position = uMvp * vec4(aPosition, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vWorldPos;
in vec3 vColor;
uniform vec3 uEye;
uniform float uWireframe;
out vec4 fragColor;
void main() {
	if (uWireframe > 0.5) {
		fragColor = vec4(0.16, 0.56, 0.66, 0.9);
		return;
	}
	vec3 n = normalize(vNormal);
	if (!gl_FrontFacing) n = -n;
	vec3 keyDir = normalize(vec3(0.6, 0.8, 0.5));
	vec3 fillDir = normalize(vec3(-0.7, -0.2, -0.4));
	vec3 viewDir = normalize(uEye - vWorldPos);
	float diffKey = max(dot(n, keyDir), 0.0);
	float diffFill = max(dot(n, fillDir), 0.0);
	float hemi = 0.28 + 0.16 * n.y;
	vec3 halfVec = normalize(keyDir + viewDir);
	float spec = pow(max(dot(n, halfVec), 0.0), 28.0) * 0.22;
	vec3 lit = vColor * (hemi + 0.68 * diffKey + 0.26 * diffFill) + vec3(spec);
	fragColor = vec4(clamp(lit, 0.0, 1.0), 1.0);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
	const shader = gl.createShader(type);
	if (!shader) return null;
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
		gl.deleteShader(shader);
		return null;
	}
	return shader;
}

function buildWireframeEdges(positions: Float32Array): Float32Array {
	const triCount = Math.floor(positions.length / 9);
	const out = new Float32Array(triCount * 18);
	for (let i = 0; i < triCount; i++) {
		const s = i * 9;
		const d = i * 18;
		out[d] = positions[s]!; out[d + 1] = positions[s + 1]!; out[d + 2] = positions[s + 2]!;
		out[d + 3] = positions[s + 3]!; out[d + 4] = positions[s + 4]!; out[d + 5] = positions[s + 5]!;
		out[d + 6] = positions[s + 3]!; out[d + 7] = positions[s + 4]!; out[d + 8] = positions[s + 5]!;
		out[d + 9] = positions[s + 6]!; out[d + 10] = positions[s + 7]!; out[d + 11] = positions[s + 8]!;
		out[d + 12] = positions[s + 6]!; out[d + 13] = positions[s + 7]!; out[d + 14] = positions[s + 8]!;
		out[d + 15] = positions[s]!; out[d + 16] = positions[s + 1]!; out[d + 17] = positions[s + 2]!;
	}
	return out;
}

function useReducedMotionPreference(): boolean {
	const [reduced, setReduced] = useState(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
		return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	});
	useEffect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const query = window.matchMedia("(prefers-reduced-motion: reduce)");
		const sync = () => setReduced(query.matches);
		sync();
		query.addEventListener("change", sync);
		return () => query.removeEventListener("change", sync);
	}, []);
	return reduced;
}

// ── Viewport renderer ───────────────────────────────────────────────────────────────────────────

function drawCanvas2dFallback(
	ctx: CanvasRenderingContext2D,
	width: number,
	height: number,
	geometry: MeshGeometry,
	orbit: OrbitState,
	wireframe: boolean,
): void {
	ctx.clearRect(0, 0, width, height);
	const { mvp } = orbitCameraMatrix(geometry.center, geometry.radius, orbit, width / Math.max(1, height));
	const total = geometry.triangleCount;
	const stride = Math.max(1, Math.ceil(total / MAX_CANVAS2D_TRIANGLES));
	const projected: Array<{ z: number; x0: number; y0: number; x1: number; y1: number; x2: number; y2: number; shade: number }> = [];
	const pos = geometry.positions;
	const norm = geometry.normals;
	const lx = 0.56, ly = 0.72, lz = 0.41;

	const project = (x: number, y: number, z: number) => {
		const w = mvp[3]! * x + mvp[7]! * y + mvp[11]! * z + mvp[15]!;
		if (w <= 1e-4) return null;
		const nx = (mvp[0]! * x + mvp[4]! * y + mvp[8]! * z + mvp[12]!) / w;
		const ny = (mvp[1]! * x + mvp[5]! * y + mvp[9]! * z + mvp[13]!) / w;
		const nz = (mvp[2]! * x + mvp[6]! * y + mvp[10]! * z + mvp[14]!) / w;
		return { x: (nx * 0.5 + 0.5) * width, y: (0.5 - ny * 0.5) * height, z: nz };
	};

	for (let i = 0; i < total; i += stride) {
		const s = i * 9;
		const p0 = project(pos[s]!, pos[s + 1]!, pos[s + 2]!);
		const p1 = project(pos[s + 3]!, pos[s + 4]!, pos[s + 5]!);
		const p2 = project(pos[s + 6]!, pos[s + 7]!, pos[s + 8]!);
		if (!p0 || !p1 || !p2) continue;
		const nx = (norm[s]! + norm[s + 3]! + norm[s + 6]!) / 3;
		const ny = (norm[s + 1]! + norm[s + 4]! + norm[s + 7]!) / 3;
		const nz = (norm[s + 2]! + norm[s + 5]! + norm[s + 8]!) / 3;
		const shade = Math.min(1, Math.max(0.2, Math.abs(nx * lx + ny * ly + nz * lz) * 0.78 + 0.25));
		projected.push({ z: (p0.z + p1.z + p2.z) / 3, x0: p0.x, y0: p0.y, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, shade });
	}
	projected.sort((a, b) => b.z - a.z);
	for (const tri of projected) {
		ctx.beginPath();
		ctx.moveTo(tri.x0, tri.y0);
		ctx.lineTo(tri.x1, tri.y1);
		ctx.lineTo(tri.x2, tri.y2);
		ctx.closePath();
		if (wireframe) {
			ctx.strokeStyle = "rgba(8, 126, 155, 0.85)";
			ctx.lineWidth = 1;
			ctx.stroke();
		} else {
			const r = Math.round(130 + tri.shade * 80);
			const g = Math.round(150 + tri.shade * 76);
			const b = Math.round(160 + tri.shade * 72);
			ctx.fillStyle = `rgb(${r},${g},${b})`;
			ctx.fill();
			ctx.strokeStyle = "rgba(19, 27, 28, 0.08)";
			ctx.lineWidth = 0.5;
			ctx.stroke();
		}
	}
}

function MeshCanvas({
	geometry,
	name,
	wireframe,
	orbitRef,
	resetCount,
	onInteract,
	onFallback,
	compact,
}: {
	geometry: MeshGeometry;
	name: string;
	wireframe: boolean;
	orbitRef: React.MutableRefObject<OrbitState>;
	resetCount: number;
	onInteract(): void;
	onFallback(usedCanvas2d: boolean): void;
	compact: boolean;
}): ReactNode {
	const { t } = useTranslation("panes");
	const hintId = useId();
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const dragRef = useRef<{ id: number; x: number; y: number; yaw: number; pitch: number } | null>(null);
	const interactedRef = useRef(false);
	const drawRef = useRef<() => void>(() => {});
	const syncLoopRef = useRef<() => void>(() => {});
	const reducedMotion = useReducedMotionPreference();
	const wireframeRef = useRef(wireframe);
	const reducedMotionRef = useRef(reducedMotion);
	const [forceCanvas2d, setForceCanvas2d] = useState(false);

	useLayoutEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const syncSize = () => {
			const dpr = Math.min(window.devicePixelRatio || 1, 2);
			const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
			const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
			if (canvas.width !== w || canvas.height !== h) {
				canvas.width = w;
				canvas.height = h;
				drawRef.current();
			}
		};
		syncSize();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(syncSize);
		observer.observe(canvas);
		return () => observer.disconnect();
	}, [forceCanvas2d]);

	useEffect(() => {
		if (resetCount > 0) drawRef.current();
	}, [resetCount]);

	useEffect(() => {
		wireframeRef.current = wireframe;
		drawRef.current();
	}, [wireframe]);

	useEffect(() => {
		reducedMotionRef.current = reducedMotion;
		syncLoopRef.current();
		drawRef.current();
	}, [reducedMotion]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		let gl: WebGL2RenderingContext | null = null;
		let lost = false;
		if (!forceCanvas2d) {
			try {
				gl = canvas.getContext("webgl2", { antialias: true, alpha: true, preserveDrawingBuffer: false });
			} catch {
				gl = null;
			}
		}

		if (!gl) {
			onFallback(true);
			const ctx2d = canvas.getContext("2d");
			if (!ctx2d) {
				drawRef.current = () => {};
				syncLoopRef.current = () => {};
				return;
			}
			let raf = 0;
			let last = performance.now();
			const paint2d = () => {
				drawCanvas2dFallback(ctx2d, canvas.width, canvas.height, geometry, orbitRef.current, wireframeRef.current);
			};
			drawRef.current = paint2d;
			const frame2d = (now: number) => {
				raf = 0;
				const dt = Math.min(0.05, (now - last) / 1000);
				last = now;
				if (!reducedMotionRef.current && !interactedRef.current && !dragRef.current) {
					orbitRef.current.yaw += dt * 0.25;
				}
				paint2d();
				if (!reducedMotionRef.current && !interactedRef.current) raf = requestAnimationFrame(frame2d);
			};
			const syncLoop = () => {
				if (reducedMotionRef.current || interactedRef.current) {
					if (raf) { cancelAnimationFrame(raf); raf = 0; }
				} else if (!raf) {
					last = performance.now();
					raf = requestAnimationFrame(frame2d);
				}
			};
			syncLoopRef.current = syncLoop;
			frame2d(last);
			return () => {
				if (raf) cancelAnimationFrame(raf);
				drawRef.current = () => {};
				syncLoopRef.current = () => {};
			};
		}

		const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
		const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
		const program = vs && fs ? gl.createProgram() : null;
		if (!vs || !fs || !program) {
			if (vs) gl.deleteShader(vs);
			if (fs) gl.deleteShader(fs);
			if (program) gl.deleteProgram(program);
			gl.getExtension("WEBGL_lose_context")?.loseContext();
			onFallback(true);
			setForceCanvas2d(true);
			return;
		}
		gl.attachShader(program, vs);
		gl.attachShader(program, fs);
		gl.linkProgram(program);
		gl.deleteShader(vs);
		gl.deleteShader(fs);
		if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
			gl.deleteProgram(program);
			gl.getExtension("WEBGL_lose_context")?.loseContext();
			onFallback(true);
			setForceCanvas2d(true);
			return;
		}
		onFallback(false);

		const vao = gl.createVertexArray();
		gl.bindVertexArray(vao);
		const posBuffer = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
		gl.bufferData(gl.ARRAY_BUFFER, geometry.positions, gl.STATIC_DRAW);
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

		const normBuffer = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, normBuffer);
		gl.bufferData(gl.ARRAY_BUFFER, geometry.normals, gl.STATIC_DRAW);
		gl.enableVertexAttribArray(1);
		gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);

		let colorBuffer: WebGLBuffer | null = null;
		if (geometry.colors) {
			colorBuffer = gl.createBuffer();
			gl.bindBuffer(gl.ARRAY_BUFFER, colorBuffer);
			gl.bufferData(gl.ARRAY_BUFFER, geometry.colors, gl.STATIC_DRAW);
			gl.enableVertexAttribArray(2);
			gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 0, 0);
		} else {
			gl.disableVertexAttribArray(2);
			gl.vertexAttrib3f(2, 0.68, 0.76, 0.8);
		}

		let wireVao: WebGLVertexArrayObject | null = null;
		let wireBuffer: WebGLBuffer | null = null;
		let wireCount = 0;
		const ensureWireframe = () => {
			if (wireVao || geometry.triangleCount > 100_000 || !gl) return;
			const wireEdges = buildWireframeEdges(geometry.positions);
			wireCount = wireEdges.length / 3;
			wireVao = gl.createVertexArray();
			gl.bindVertexArray(wireVao);
			wireBuffer = gl.createBuffer();
			gl.bindBuffer(gl.ARRAY_BUFFER, wireBuffer);
			gl.bufferData(gl.ARRAY_BUFFER, wireEdges, gl.STATIC_DRAW);
			gl.enableVertexAttribArray(0);
			gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
			gl.disableVertexAttribArray(1);
			gl.disableVertexAttribArray(2);
		};

		const uMvp = gl.getUniformLocation(program, "uMvp");
		const uEye = gl.getUniformLocation(program, "uEye");
		const uUseColor = gl.getUniformLocation(program, "uUseColor");
		const uWireframe = gl.getUniformLocation(program, "uWireframe");
		const handleLost = (event: Event) => {
			event.preventDefault();
			lost = true;
			onFallback(true);
			setForceCanvas2d(true);
		};
		canvas.addEventListener("webglcontextlost", handleLost);

		gl.enable(gl.DEPTH_TEST);
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
		gl.clearColor(0, 0, 0, 0);

		const paint = () => {
			if (lost || !gl) return;
			gl.viewport(0, 0, canvas.width, canvas.height);
			gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
			// biome-ignore lint/correctness/useHookAtTopLevel: WebGL2RenderingContext method, not a React hook
			gl.useProgram(program);
			const { mvp, eye } = orbitCameraMatrix(geometry.center, geometry.radius, orbitRef.current, canvas.width / Math.max(1, canvas.height));
			gl.uniformMatrix4fv(uMvp, false, mvp);
			gl.uniform3f(uEye, eye[0], eye[1], eye[2]);
			gl.uniform1f(uUseColor, geometry.colors ? 1 : 0);
			if (wireframeRef.current) ensureWireframe();
			if (wireframeRef.current && wireVao && wireCount > 0) {
				gl.uniform1f(uWireframe, 1);
				gl.bindVertexArray(wireVao);
				gl.drawArrays(gl.LINES, 0, wireCount);
			} else {
				gl.uniform1f(uWireframe, 0);
				gl.bindVertexArray(vao);
				gl.drawArrays(gl.TRIANGLES, 0, geometry.vertexCount);
			}
		};
		drawRef.current = paint;

		let raf = 0;
		let last = performance.now();
		const render = (now: number) => {
			raf = 0;
			if (lost || !gl) return;
			const dt = Math.min(0.05, (now - last) / 1000);
			last = now;
			if (!reducedMotionRef.current && !interactedRef.current && !dragRef.current) {
				orbitRef.current.yaw += dt * 0.28;
			}
			paint();
			if (!reducedMotionRef.current && !interactedRef.current) raf = requestAnimationFrame(render);
		};
		const syncLoop = () => {
			if (lost || reducedMotionRef.current || interactedRef.current) {
				if (raf) { cancelAnimationFrame(raf); raf = 0; }
			} else if (!raf) {
				last = performance.now();
				raf = requestAnimationFrame(render);
			}
		};
		syncLoopRef.current = syncLoop;
		render(last);

		return () => {
			if (raf) cancelAnimationFrame(raf);
			drawRef.current = () => {};
			syncLoopRef.current = () => {};
			canvas.removeEventListener("webglcontextlost", handleLost);
			if (wireVao) gl.deleteVertexArray(wireVao);
			if (wireBuffer) gl.deleteBuffer(wireBuffer);
			if (vao) gl.deleteVertexArray(vao);
			if (posBuffer) gl.deleteBuffer(posBuffer);
			if (normBuffer) gl.deleteBuffer(normBuffer);
			if (colorBuffer) gl.deleteBuffer(colorBuffer);
			gl.deleteProgram(program);
			gl.getExtension("WEBGL_lose_context")?.loseContext();
		};
	}, [geometry, orbitRef, forceCanvas2d, onFallback]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			interactedRef.current = true;
			onInteract();
			const scale = event.deltaMode === 1 ? 16 : 1;
			const factor = Math.exp(-event.deltaY * scale * 0.002);
			orbitRef.current.zoom = Math.min(8, Math.max(0.25, orbitRef.current.zoom * factor));
			drawRef.current();
		};
		canvas.addEventListener("wheel", onWheel, { passive: false });
		return () => canvas.removeEventListener("wheel", onWheel);
	}, [orbitRef, onInteract, forceCanvas2d]);

	return (
		<>
			<span id={hintId} className="sr-only">{t("files.mesh.controlsHint")}</span>
			<canvas
				key={forceCanvas2d ? "2d" : "gl"}
				ref={canvasRef}
				tabIndex={0}
				role="img"
				aria-label={t("files.mesh.canvasLabel", { name })}
				aria-describedby={hintId}
				className={cn(
					"block w-full cursor-grab touch-none select-none active:cursor-grabbing",
					compact ? "h-56" : "h-full min-h-64 flex-1",
					focusRingInset,
				)}
				onPointerDown={event => {
					if (event.button !== 0) return;
					interactedRef.current = true;
					onInteract();
					dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY, yaw: orbitRef.current.yaw, pitch: orbitRef.current.pitch };
					event.currentTarget.setPointerCapture?.(event.pointerId);
				}}
				onPointerMove={event => {
					const drag = dragRef.current;
					if (!drag || drag.id !== event.pointerId) return;
					orbitRef.current.yaw = drag.yaw - (event.clientX - drag.x) * 0.008;
					orbitRef.current.pitch = Math.min(MAX_PITCH, Math.max(MIN_PITCH, drag.pitch + (event.clientY - drag.y) * 0.008));
					drawRef.current();
				}}
				onPointerUp={event => {
					if (dragRef.current?.id === event.pointerId) dragRef.current = null;
				}}
				onPointerCancel={() => {
					dragRef.current = null;
				}}
				onKeyDown={event => {
					if (event.metaKey || event.ctrlKey || event.altKey) return;
					let handled = true;
					if (event.key === "ArrowLeft") orbitRef.current.yaw -= 0.14;
					else if (event.key === "ArrowRight") orbitRef.current.yaw += 0.14;
					else if (event.key === "ArrowUp") orbitRef.current.pitch = Math.min(MAX_PITCH, orbitRef.current.pitch + 0.12);
					else if (event.key === "ArrowDown") orbitRef.current.pitch = Math.max(MIN_PITCH, orbitRef.current.pitch - 0.12);
					else if (event.key === "+" || event.key === "=") orbitRef.current.zoom = Math.min(8, orbitRef.current.zoom * 1.15);
					else if (event.key === "-" || event.key === "_") orbitRef.current.zoom = Math.max(0.25, orbitRef.current.zoom / 1.15);
					else if (event.key === "r" || event.key === "R" || event.key === "0") {
						orbitRef.current = { ...DEFAULT_ORBIT };
					} else {
						handled = false;
					}
					if (!handled) return;
					event.preventDefault();
					interactedRef.current = true;
					onInteract();
					drawRef.current();
				}}
			/>
		</>
	);
}

/** Clean wrapping fallback card for formats without an inline parser (FBX, USD*, WRL, 3DS, external glTF). */
export function UnsupportedMeshCard({
	name,
	path,
	formatLabel,
	reason,
}: {
	name: string;
	path?: string;
	formatLabel: string;
	reason?: "format" | "external";
}): ReactNode {
	const { t } = useTranslation("panes");
	const canOpen = Boolean(path && typeof window !== "undefined" && typeof window.vomp?.invoke === "function");
	return (
		<div className="flex w-full min-w-0 max-w-full flex-col gap-2 overflow-hidden rounded-md border border-border bg-inset p-3">
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<Cube aria-hidden className="size-4 shrink-0 text-fg-muted" />
				<span className="rounded-sm border border-border bg-panel px-1.5 py-0.5 font-mono text-xs font-semibold text-fg-muted uppercase">
					{formatLabel}
				</span>
				<span className="min-w-0 flex-1 break-all font-mono text-xs text-fg">{name}</span>
			</div>
			<p className="break-words text-sm text-fg-muted">
				{reason === "external" ? t("files.mesh.unsupportedExternal") : t("files.mesh.unsupported", { format: formatLabel.toUpperCase() })}{" "}
				{t("files.mesh.unsupportedDetail")}
			</p>
			{canOpen && path && (
				<div className="flex flex-wrap items-center gap-2">
					<Button size="sm" variant="secondary" icon={<ArrowSquareOut />} onClick={() => openWithDefaultApp(path, t)}>
						{t("files.mesh.openDefault")}
					</Button>
					<Button size="sm" variant="ghost" icon={<FolderSimpleDashed />} onClick={() => void window.vomp.invoke("app:showItem", path)}>
						{revealLabel(t)}
					</Button>
				</div>
			)}
		</div>
	);
}

/** Lazy 3D preview container owning one active WebGL2 context (unmounts inline while expanded). */
export function MeshPreview({
	path,
	name,
	revision = 0,
	data,
	compact = true,
	className,
}: {
	path?: string;
	name?: string;
	revision?: number;
	data?: Uint8Array;
	compact?: boolean;
	className?: string;
}): ReactNode {
	const { t } = useTranslation("panes");
	const displayName = useMemo(() => name ?? (path ? baseNameOf(path) : "model"), [name, path]);
	const info = useMemo(() => meshFormatInfo(path ?? displayName), [path, displayName]);
	const orbitRef = useRef<OrbitState>({ ...DEFAULT_ORBIT });
	const [wireframe, setWireframe] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const [usedFallback, setUsedFallback] = useState(false);
	const [resetCount, setResetCount] = useState(0);
	const [state, setState] = useState<
		| { kind: "loading" }
		| { kind: "ready"; geometry: MeshGeometry }
		| { kind: "unsupported"; reason: "format" | "external"; formatLabel: string }
		| { kind: "tooLarge"; message: string }
		| { kind: "error" }
	>(() => {
		if (info && !info.native) return { kind: "unsupported", reason: "format", formatLabel: info.ext.toUpperCase() };
		return { kind: "loading" };
	});
	const handleInteract = useCallback(() => {}, []);
	const handleFallback = useCallback((fallback: boolean) => setUsedFallback(fallback), []);

	useEffect(() => {
		if (!info?.native) {
			setState({ kind: "unsupported", reason: "format", formatLabel: info?.ext.toUpperCase() ?? "3D" });
			return;
		}
		const controller = new AbortController();
		let live = true;
		let source: FileSource | null = null;
		setState({ kind: "loading" });
		const run = async () => {
			let bytes: Uint8Array;
			if (data) {
				if (data.byteLength > MAX_COMPRESSED_MESH_BYTES) {
					throw new MeshSizeLimitError("Mesh exceeds the 32 MiB inline preview limit.");
				}
				bytes = data;
			} else if (path && typeof window !== "undefined" && typeof window.vomp?.invoke === "function") {
				source = await grantFileSource(path, revision);
				if (!live) { source.release(); source = null; return; }
				const response = await fetch(source.src, { signal: controller.signal });
				if (response.status === 413) throw new MeshSizeLimitError("Mesh exceeds the 32 MiB inline preview limit.");
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const contentLength = Number(response.headers.get("content-length") ?? "0");
				if (Number.isFinite(contentLength) && contentLength > MAX_COMPRESSED_MESH_BYTES) {
					throw new MeshSizeLimitError("Mesh exceeds the 32 MiB inline preview limit.");
				}
				if (response.body) {
					bytes = await readBoundedStream(response.body.getReader(), MAX_COMPRESSED_MESH_BYTES, controller.signal);
				} else {
					const ab = await response.arrayBuffer();
					if (ab.byteLength > MAX_COMPRESSED_MESH_BYTES) throw new MeshSizeLimitError("Mesh exceeds the 32 MiB inline preview limit.");
					bytes = new Uint8Array(ab);
				}
			} else {
				throw new Error("No mesh source.");
			}
			const geometry = await parseMeshBytes(bytes, path ?? displayName, undefined, controller.signal);
			if (live) setState({ kind: "ready", geometry });
		};
		void run().catch(error => {
			if (!live || (error instanceof DOMException && error.name === "AbortError")) return;
			if (error instanceof UnsupportedMeshError) {
				setState({ kind: "unsupported", reason: error.reason, formatLabel: info.ext.toUpperCase() });
			} else if (error instanceof MeshSizeLimitError) {
				setState({ kind: "tooLarge", message: error.message });
			} else {
				setState({ kind: "error" });
			}
		});
		return () => {
			live = false;
			controller.abort();
			source?.release();
		};
	}, [path, displayName, revision, data, info]);

	if (state.kind === "unsupported") {
		return <UnsupportedMeshCard name={displayName} path={path} formatLabel={state.formatLabel} reason={state.reason} />;
	}
	if (state.kind === "tooLarge") {
		return (
			<div className="flex w-full min-w-0 flex-col gap-2 rounded-md border border-border bg-inset p-3 text-sm text-fg-muted">
				<span className="break-all font-mono text-xs text-fg">{displayName}</span>
				<p>{t("files.mesh.tooLarge")}</p>
			</div>
		);
	}
	if (state.kind === "error") {
		return (
			<div className="flex w-full min-w-0 flex-col gap-2 rounded-md border border-border bg-inset p-3 text-sm text-fg-muted">
				<span className="break-all font-mono text-xs text-fg">{displayName}</span>
				<p>{t("files.mesh.unavailable")}</p>
			</div>
		);
	}
	if (state.kind === "loading") {
		return (
			<div role="status" className={cn("flex w-full min-w-0 items-center justify-center gap-2 rounded-md border border-border bg-inset p-4 text-sm text-fg-muted", compact ? "h-56" : "min-h-64 flex-1")}>
				<Spinner /> <span>{t("files.mesh.loading")}</span>
			</div>
		);
	}

	const toolbar = (
		<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border px-2.5 py-1.5 text-xs text-fg-muted">
			<span className="min-w-0 truncate font-mono" title={path ?? displayName}>{displayName}</span>
			<div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
				<span>{t("files.mesh.stats", { triangles: state.geometry.triangleCount.toLocaleString() })}</span>
				{usedFallback && <span>{t("files.mesh.fallbackCanvas")}</span>}
				<Button size="sm" variant="ghost" aria-pressed={wireframe} onClick={() => setWireframe(prev => !prev)}>
					{t(wireframe ? "files.mesh.solid" : "files.mesh.wireframe")}
				</Button>
				<Button size="sm" variant="ghost" onClick={() => { orbitRef.current = { ...DEFAULT_ORBIT }; setResetCount(n => n + 1); }}>
					{t("files.mesh.resetView")}
				</Button>
				{!expanded && (
					<IconButton size="sm" label={t("files.mesh.expand")} icon={<ArrowsOut />} onClick={() => setExpanded(true)} />
				)}
			</div>
		</div>
	);

	return (
		<div className={cn("flex w-full min-w-0 max-w-full flex-col overflow-hidden rounded-md border border-border bg-inset", !compact && "flex-1", className)}>
			{toolbar}
			{expanded ? (
				<div className={cn("flex items-center justify-center p-4 text-xs text-fg-muted", compact ? "h-56" : "min-h-64 flex-1")}>
					{t("files.mesh.expandedPlaceholder")}
				</div>
			) : (
				<MeshCanvas
					geometry={state.geometry}
					name={displayName}
					wireframe={wireframe}
					orbitRef={orbitRef}
					resetCount={resetCount}
					onInteract={handleInteract}
					onFallback={handleFallback}
					compact={compact}
				/>
			)}
			<Dialog open={expanded} onOpenChange={setExpanded}>
				<DialogContent
					size="full"
					title={<span className="block truncate" title={path ?? displayName}>{displayName}</span>}
					actions={
						<>
							<Button size="sm" variant="ghost" aria-pressed={wireframe} onClick={() => setWireframe(prev => !prev)}>
								{t(wireframe ? "files.mesh.solid" : "files.mesh.wireframe")}
							</Button>
							{path && typeof window !== "undefined" && typeof window.vomp?.invoke === "function" && (
								<>
									<IconButton size="sm" label={t("files.mesh.openDefault")} icon={<ArrowSquareOut />} onClick={() => openWithDefaultApp(path, t)} />
									<IconButton size="sm" label={revealLabel(t)} icon={<FolderSimpleDashed />} onClick={() => void window.vomp.invoke("app:showItem", path)} />
								</>
							)}
						</>
					}
				>
					{expanded && (
						<div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden rounded-md bg-inset">
							<MeshCanvas
								geometry={state.geometry}
								name={displayName}
								wireframe={wireframe}
								orbitRef={orbitRef}
								resetCount={resetCount}
								onInteract={handleInteract}
								onFallback={handleFallback}
								compact={false}
							/>
						</div>
					)}
				</DialogContent>
			</Dialog>
		</div>
	);
}
