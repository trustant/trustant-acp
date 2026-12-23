/*
 * Copyright 2025-2026 Nuvolaris Inc
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * Figma link import (trustant/trustant#343): reads one frame through the REST
 * API and returns a short outline plus a PNG. Only reading: Figma's REST API
 * cannot draw, which is the job of the Trustant plugin.
 *
 * The token stays here. Trustant passes the path of its file; the path is taken
 * out of the environment on load, so no agent process inherits it.
 */
import { readFileSync } from "node:fs";

const TOKEN_FILE = process.env.TRUSTANT_FIGMA_TOKEN_FILE;
delete process.env.TRUSTANT_FIGMA_TOKEN_FILE;

const API = "https://api.figma.com";
const TIMEOUT_MS = 60_000;
const MAX_JSON_BYTES = 30 * 1024 * 1024;
const MAX_PNG_BYTES = 5 * 1024 * 1024;
export const MAX_OUTLINE_CHARS = 60_000;

export interface FigmaLink {
	key: string;
	nodeId?: string;
}
export interface FigmaFrame {
	id: string;
	name: string;
	page: string;
}
export type FigmaImport =
	| { frames: FigmaFrame[] }
	| { name: string; source: string; outline: string; png?: string };

type Json = Record<string, unknown>;
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export function figmaToken(file = TOKEN_FILE): string {
	if (!file) return "";
	try {
		return readFileSync(file, "utf8").trim();
	} catch {
		return "";
	}
}

/** Accept a link to a Figma file and nothing else: the key goes into a URL. */
export function parseFigmaLink(link: string): FigmaLink {
	const bad = () =>
		new Error(
			"Bad request: paste a Figma link, like https://www.figma.com/design/<file>/<name>?node-id=1-2",
		);
	let url: URL;
	try {
		url = new URL(link.trim());
	} catch {
		throw bad();
	}
	if (
		url.protocol !== "https:" ||
		!["www.figma.com", "figma.com"].includes(url.host)
	) {
		throw bad();
	}
	const match =
		/^\/(?:design|file|proto)\/([A-Za-z0-9]{10,64})(?:\/branch\/([A-Za-z0-9]{10,64}))?(?:\/|$)/.exec(
			url.pathname,
		);
	if (!match) throw bad();
	const raw = url.searchParams.get("node-id");
	return {
		key: match[2] ?? match[1],
		...(raw ? { nodeId: figmaNodeId(raw) } : {}),
	};
}

/** Links write 1-2 for the node 1:2; instances look like I1:2;3:4. */
export function figmaNodeId(raw: string): string {
	const id = raw.replaceAll("-", ":");
	if (!/^I?\d+:\d+(?:;\d+:\d+)*$/.test(id)) {
		throw new Error("Bad request: the Figma link has an invalid node-id");
	}
	return id;
}

async function readLimited(
	response: Response,
	limit: number,
	what: string,
): Promise<Buffer> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = response.body?.getReader();
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel();
			throw new Error(`Bad request: ${what} is too large. Link to a smaller frame.`);
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

async function figmaGet(
	path: string,
	token: string,
	fetchImpl: FetchLike,
): Promise<Json> {
	let response: Response;
	try {
		response = await fetchImpl(API + path, {
			headers: { "X-Figma-Token": token },
			redirect: "error",
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
	} catch {
		throw new Error("Upstream: Figma did not answer. Try again.");
	}
	if (!response.ok) {
		await response.body?.cancel();
		switch (response.status) {
			case 401:
			case 403:
				throw new Error(
					"Forbidden: Figma refused the token. Check in Configure that it is still valid, can read file content, and that you can open the file.",
				);
			case 404:
				throw new Error(
					"Bad request: Figma has no such file, or your account cannot open it.",
				);
			case 429: {
				const wait = Number(response.headers.get("retry-after"));
				throw new Error(
					`Upstream: Figma's request limit is reached.${wait > 0 ? ` Try again in ${wait} seconds.` : " Try again later."}`,
				);
			}
			default:
				throw new Error(`Upstream: Figma answered HTTP ${response.status}.`);
		}
	}
	const body = await readLimited(response, MAX_JSON_BYTES, "this Figma file");
	try {
		return JSON.parse(body.toString("utf8")) as Json;
	} catch {
		throw new Error("Upstream: Figma sent an answer that could not be read.");
	}
}

const list = (value: unknown): Json[] =>
	Array.isArray(value) ? (value as Json[]) : [];
const round = (value: unknown): number => Math.round(Number(value) || 0);

function hex(color: unknown, opacity: unknown): string {
	const c = (color ?? {}) as Json;
	const part = (value: unknown) =>
		Math.round(Math.min(1, Math.max(0, Number(value) || 0)) * 255)
			.toString(16)
			.padStart(2, "0");
	const alpha = Number(c.a ?? 1) * Number(opacity ?? 1);
	return `#${part(c.r)}${part(c.g)}${part(c.b)}${alpha < 0.995 ? part(alpha) : ""}`;
}

function paint(paints: unknown): string {
	return list(paints)
		.filter((p) => p.visible !== false)
		.map((p) =>
			p.type === "SOLID"
				? hex(p.color, p.opacity)
				: p.type === "IMAGE"
					? "image"
					: `gradient(${list(p.gradientStops)
							.map((s) => hex(s.color, p.opacity))
							.join(",")})`,
		)
		.join("+");
}

/** One line per visible layer: what is needed to rebuild it, nothing else. */
export function figmaOutline(root: Json, limit = MAX_OUTLINE_CHARS): string {
	const lines: string[] = [];
	const origin = (root.absoluteBoundingBox ?? {}) as Json;
	let length = 0;
	let cut = false;
	const visit = (node: Json, depth: number): void => {
		if (cut || node.visible === false) return;
		const box = (node.absoluteBoundingBox ?? {}) as Json;
		const parts = [
			String(node.type ?? "NODE"),
			JSON.stringify(String(node.name ?? "").slice(0, 80)),
			`${round(box.width)}x${round(box.height)}`,
			`at ${round(Number(box.x) - Number(origin.x))},${round(Number(box.y) - Number(origin.y))}`,
		];
		const add = (key: string, value: unknown) => {
			if (value !== undefined && value !== "" && value !== 0) {
				parts.push(`${key}=${String(value)}`);
			}
		};
		if (node.layoutMode === "HORIZONTAL" || node.layoutMode === "VERTICAL") {
			add("layout", node.layoutMode === "HORIZONTAL" ? "row" : "column");
			add("gap", node.itemSpacing);
			const padding = ["Top", "Right", "Bottom", "Left"].map((side) =>
				round(node[`padding${side}`]),
			);
			if (padding.some(Boolean)) add("padding", padding.join(","));
			add("justify", node.primaryAxisAlignItems);
			add("align", node.counterAxisAlignItems);
		}
		add("fill", paint(node.fills));
		add("stroke", paint(node.strokes));
		add("radius", node.cornerRadius);
		if (typeof node.opacity === "number") add("opacity", node.opacity);
		if (node.type === "TEXT") {
			const style = (node.style ?? {}) as Json;
			parts.push(
				`font=${JSON.stringify(style.fontFamily ?? "")} ${round(style.fontSize)}px/${round(style.lineHeightPx)}px ${round(style.fontWeight)}`,
				`text=${JSON.stringify(String(node.characters ?? "").slice(0, 2000))}`,
			);
		}
		const line = `${"  ".repeat(Math.min(depth, 30))}${parts.join(" ")}`;
		length += line.length + 1;
		if (length > limit) {
			cut = true;
			lines.push("[The rest of the design is left out: it is too long.]");
			return;
		}
		lines.push(line);
		// The parts of an icon say nothing that the picture does not.
		if (node.type === "BOOLEAN_OPERATION") return;
		for (const child of list(node.children)) visit(child, depth + 1);
	};
	visit(root, 0);
	return lines.join("\n");
}

async function renderPng(
	link: { key: string; nodeId: string },
	token: string,
	fetchImpl: FetchLike,
): Promise<string | undefined> {
	const id = encodeURIComponent(link.nodeId);
	const answer = await figmaGet(
		`/v1/images/${link.key}?ids=${id}&format=png&scale=1`,
		token,
		fetchImpl,
	);
	const address = ((answer.images ?? {}) as Json)[link.nodeId];
	if (typeof address !== "string") return undefined;
	const url = new URL(address);
	if (url.protocol !== "https:") return undefined;
	// The picture is on a storage host: the token must not go there.
	const response = await fetchImpl(url.href, {
		redirect: "error",
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!response.ok) return undefined;
	const png = await readLimited(response, MAX_PNG_BYTES, "the picture");
	const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
	return png.subarray(0, 4).equals(signature)
		? png.toString("base64")
		: undefined;
}

/**
 * Import the frame a link points to. A link to a whole file returns its frames
 * instead, for the user to choose one.
 */
export async function importFigma(
	link: string,
	nodeId?: string,
	token = figmaToken(),
	fetchImpl: FetchLike = fetch,
): Promise<FigmaImport> {
	const parsed = parseFigmaLink(link);
	const id = nodeId ? figmaNodeId(nodeId) : parsed.nodeId;
	if (!token) {
		throw new Error(
			"Bad request: add a Figma token in Trustant's Configure page to attach Figma links.",
		);
	}
	const frames = (pages: Json[]): FigmaFrame[] =>
		pages.flatMap((page) =>
			list(page.children)
				.filter((n) =>
					["FRAME", "COMPONENT", "COMPONENT_SET", "SECTION"].includes(
						String(n.type),
					),
				)
				.map((n) => ({
					id: String(n.id),
					name: String(n.name),
					page: String(page.name),
				})),
		);
	if (!id) {
		const file = await figmaGet(
			`/v1/files/${parsed.key}?depth=2`,
			token,
			fetchImpl,
		);
		return { frames: frames(list(((file.document ?? {}) as Json).children)) };
	}
	const answer = await figmaGet(
		`/v1/files/${parsed.key}/nodes?ids=${encodeURIComponent(id)}`,
		token,
		fetchImpl,
	);
	const node = (((answer.nodes ?? {}) as Json)[id] as Json | undefined)
		?.document as Json | undefined;
	if (!node) {
		throw new Error("Bad request: the Figma file has no layer with that node-id.");
	}
	// A link copied from an empty selection points to the page.
	if (node.type === "CANVAS") return { frames: frames([node]) };
	// Without its picture the outline is still useful, so a failure there is
	// not a failure of the import.
	const png = await renderPng(
		{ key: parsed.key, nodeId: id },
		token,
		fetchImpl,
	).catch(() => undefined);
	return {
		name: `${String(answer.name ?? "Figma")} / ${String(node.name ?? id)}`,
		source: `https://www.figma.com/design/${parsed.key}?node-id=${id.replaceAll(":", "-")}`,
		outline: figmaOutline(node),
		...(png ? { png } : {}),
	};
}
