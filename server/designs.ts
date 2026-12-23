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
 * Prototypes saved by Design mode in the application, design/<id>/
 * (trustant/trustant#343). The folder is application content, which a pulled
 * repository can fill with anything: names are checked, links are not followed.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface DesignSummary {
	id: string;
	name: string;
	screens: string[];
	revision: number;
	updatedAt: string;
	drawn: boolean;
	/** The drawing in Figma, when the plugin could tell its file. */
	url?: string;
}
export interface DesignContent extends DesignSummary {
	json: string;
	images: { name: string; data: string }[];
}

const ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const FIGMA_URL =
	/^https:\/\/www\.figma\.com\/design\/[A-Za-z0-9]+(?:\?node-id=[\w%-]+)?$/;
const MAX_IMAGES = 9;

function readRegular(path: string): Buffer | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = fstatSync(fd);
		if (!info.isFile() || info.size > MAX_FILE_BYTES) return undefined;
		return readFileSync(fd);
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function designDirectory(projectDir: string, id: string): string | undefined {
	if (!ID.test(id)) return undefined;
	const root = join(projectDir, "design");
	const dir = join(root, id);
	try {
		return lstatSync(root).isDirectory() && lstatSync(dir).isDirectory()
			? dir
			: undefined;
	} catch {
		return undefined;
	}
}

function readObject(path: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(
			readRegular(path)?.toString("utf8") ?? "",
		);
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function summary(dir: string, id: string): DesignSummary | undefined {
	const design = readObject(join(dir, "design.json"));
	if (design?.version !== 1 || !Array.isArray(design.screens)) return undefined;
	const revision = Number(design.revision) || 1;
	const result = readObject(join(dir, "result.json"));
	// A picture of an older revision would show the agent the wrong thing.
	const drawn = result?.revision === revision;
	const url = drawn ? String(result?.url ?? "") : "";
	return {
		id,
		name: String(design.name ?? id),
		screens: (design.screens as { id?: unknown; name?: unknown }[]).map(
			(screen) => String(screen?.name ?? screen?.id ?? ""),
		),
		revision,
		updatedAt: String(design.updatedAt ?? ""),
		drawn,
		// The file may come from a pulled repository.
		...(FIGMA_URL.test(url) ? { url } : {}),
	};
}

/** The prototypes of the application, the last saved first. */
export function listDesigns(projectDir: string): DesignSummary[] {
	let names: string[];
	try {
		names = readdirSync(join(projectDir, "design"));
	} catch {
		return [];
	}
	return names
		.flatMap((id) => {
			const dir = designDirectory(projectDir, id);
			const found = dir && summary(dir, id);
			return found ? [found] : [];
		})
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function readDesign(projectDir: string, id: string): DesignContent {
	const dir = designDirectory(projectDir, id);
	const found = dir && summary(dir, id);
	if (!dir || !found) throw new Error("Bad request: no such prototype");
	const design = readObject(join(dir, "design.json")) ?? {};
	const images: DesignContent["images"] = [];
	if (found.drawn) {
		for (const screen of (design.screens as { id?: unknown; name?: unknown }[]).slice(0, MAX_IMAGES)) {
			const screenId = String(screen?.id ?? "");
			const png = ID.test(screenId)
				? readRegular(join(dir, `${screenId}.png`))
				: undefined;
			if (png) {
				images.push({
					name: String(screen.name ?? screenId),
					data: png.toString("base64"),
				});
			}
		}
	}
	return { ...found, json: JSON.stringify(design), images };
}
