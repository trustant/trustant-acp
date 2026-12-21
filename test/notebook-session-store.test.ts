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

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionStore } from "../server/session-store";
import type { NotebookSessionState } from "../src/types/notebook";
import {
	NOTEBOOK_OUTPUT_PART_CHARS,
	NOTEBOOK_SAVE_CHUNK_CHARS,
	chunkNotebookRecords,
	notebookStateDelta,
	notebookStateToRecords,
} from "../src/services/notebook";

const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((dir) => rm(dir, { recursive: true })),
	);
});

function state(): NotebookSessionState {
	return {
		version: 1,
		source: { repository: "owner/repo", ref: "main" },
		notebookName: "Flow",
		path: "flow.md",
		fileSha: "file",
		readmeSha: "readme",
		nodes: [
			{
				id: "node",
				kind: "notebook",
				prompt: "Prompt",
				outputs: [
					{
						kind: "assistant",
						id: "output",
						text: "Answer",
						thoughts: "",
					},
				],
			},
		],
		selectedNodeId: "node",
		dirty: false,
		template: {
			name: "Notebook",
			repo: "trustable-ai/templates",
			file: "one.md",
			edited: false,
			extra: {},
		},
	};
}

describe("notebook session persistence", () => {
	it("saves, restores, forks, and deletes the notebook sidecar", async () => {
		const dir = await mkdtemp(join(tmpdir(), "truacp-notebook-"));
		dirs.push(dir);
		const store = new SessionStore(dir);
		await store.saveNotebookState("source", state());
		expect(await store.loadNotebookState("source")).toEqual(state());
		await store.cloneNotebookState("source", "fork");
		expect(await store.loadNotebookState("fork")).toEqual(state());
		await store.deleteSession("source");
		expect(await store.loadNotebookState("source")).toBeNull();
		expect(await store.loadNotebookState("fork")).toEqual(state());
	});

	async function store() {
		const dir = await mkdtemp(join(tmpdir(), "truacp-notebook-"));
		dirs.push(dir);
		return { dir, store: new SessionStore(dir) };
	}

	it("writes the first chunk and appends the rest of a long output", async () => {
		const { dir, store: s } = await store();
		const long = state();
		const output = long.nodes[0].outputs[0];
		if (output.kind !== "assistant") throw new Error("unexpected");
		// Over the old 200,000 bound, and over one part and one request.
		output.text = "x".repeat(NOTEBOOK_SAVE_CHUNK_CHARS + 250_001);
		output.thoughts = "y".repeat(NOTEBOOK_OUTPUT_PART_CHARS + 1);
		long.nodes[0].outputs.push({
			kind: "tool",
			id: "tool",
			title: "read",
			status: "completed",
		});
		const chunks = chunkNotebookRecords(notebookStateToRecords(long));
		expect(chunks.length).toBeGreaterThan(1);
		await s.writeNotebookChunk("long", "a", chunks[0], false);
		// Nothing is visible until the last chunk commits the save.
		expect(await s.loadNotebookState("long")).toBeNull();
		for (let i = 1; i < chunks.length; i++) {
			await s.appendNotebookChunk(
				"long",
				"a",
				chunks[i],
				i === chunks.length - 1,
			);
		}
		expect(await s.loadNotebookState("long")).toEqual(long);
		const lines = (
			await readFile(join(dir, "notebooks", "long.jsonl"), "utf8")
		)
			.split("\n")
			.filter(Boolean);
		expect((JSON.parse(lines[0]) as { type: string }).type).toBe("head");
		expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(
			2 * NOTEBOOK_OUTPUT_PART_CHARS + 1_000,
		);
		// The whole-state save takes the same path.
		await s.saveNotebookState("whole", long);
		expect(await s.loadNotebookState("whole")).toEqual(long);
	});

	it("refuses an append of a replaced save and keeps the previous sidecar", async () => {
		const { store: s } = await store();
		await s.saveNotebookState("session", state());
		const records = notebookStateToRecords(state());
		await s.writeNotebookChunk("session", "old", [records[0]], false);
		await s.writeNotebookChunk("session", "new", [records[0]], false);
		await expect(
			s.appendNotebookChunk("session", "old", records.slice(1), true),
		).rejects.toThrow(/^Conflict:/);
		// An invalid save is dropped at commit.
		await expect(
			s.appendNotebookChunk(
				"session",
				"new",
				[
					{
						type: "output",
						node: "missing",
						output: {
							kind: "tool",
							id: "t",
							title: "x",
							status: "y",
						},
					},
				],
				true,
			),
		).rejects.toThrow(/^Bad request:/);
		expect(await s.loadNotebookState("session")).toEqual(state());
		await expect(
			s.appendNotebookChunk("session", "new", records.slice(1), true),
		).rejects.toThrow(/^Conflict:/);
	});

	it("appends changes to the committed sidecar, and only to that one", async () => {
		const { dir, store: s } = await store();
		const saved = state();
		await s.writeNotebookChunk(
			"session",
			"a",
			notebookStateToRecords(saved),
			true,
		);
		const next = state();
		const output = next.nodes[0].outputs[0];
		if (output.kind !== "assistant") throw new Error("unexpected");
		output.text = "Answer, continued";
		next.selectedNodeId = null;
		const delta = notebookStateDelta(saved, next) ?? [];
		const file = join(dir, "notebooks", "session.jsonl");
		const before = await readFile(file, "utf8");
		await s.appendNotebookDelta("session", "a", delta);
		const after = await readFile(file, "utf8");
		// Appended: what was there is untouched.
		expect(after.startsWith(before)).toBe(true);
		expect(await s.loadNotebookState("session")).toEqual(next);

		await expect(
			s.appendNotebookDelta("session", "other", delta),
		).rejects.toThrow(/^Conflict:/);
		await expect(
			s.appendNotebookDelta("session", "a", [
				{ type: "node", id: "x", kind: "input", prompt: "p" },
			]),
		).rejects.toThrow(/^Bad request:/);
		await expect(
			s.appendNotebookDelta("session", "a", [
				{
					type: "output",
					node: "missing",
					output: { kind: "tool", id: "t", title: "x", status: "y" },
				},
			]),
		).rejects.toThrow(/^Bad request:/);
		// A restarted server does not know what is on disk: full save needed.
		await expect(
			new SessionStore(dir).appendNotebookDelta("session", "a", delta),
		).rejects.toThrow(/^Conflict:/);

		// An append cut short by a crash loses that change only.
		await writeFile(file, `${after}{"type":"output","node":"no`);
		expect(await s.loadNotebookState("session")).toEqual(next);
	});

	it("reads a sidecar written before the chunked format, then replaces it", async () => {
		const { dir, store: s } = await store();
		await mkdir(join(dir, "notebooks"), { recursive: true });
		const legacy = join(dir, "notebooks", "old.json");
		await writeFile(legacy, JSON.stringify(state()));
		expect(await s.loadNotebookState("old")).toEqual(state());
		await s.saveNotebookState("old", { ...state(), dirty: true });
		expect((await s.loadNotebookState("old"))?.dirty).toBe(true);
		await expect(readFile(legacy, "utf8")).rejects.toThrow();
	});
});
