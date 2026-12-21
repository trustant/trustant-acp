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

import { describe, expect, it } from "vitest";
import {
	NOTEBOOK_OUTPUT_PART_CHARS,
	chunkNotebookRecords,
	normalizeNotebookRecord,
	notebookRecordsToState,
	notebookStateToRecords,
} from "../src/services/notebook";
import type { NotebookSessionState } from "../src/types/notebook";

const part = NOTEBOOK_OUTPUT_PART_CHARS;

function state(text: string, thoughts = ""): NotebookSessionState {
	return {
		version: 1,
		source: { repository: "owner/repo", ref: "main" },
		notebookName: "Flow",
		path: "flow.md",
		fileSha: "",
		readmeSha: "",
		nodes: [
			{
				id: "one",
				kind: "notebook",
				prompt: "First",
				outputs: [
					{ kind: "assistant", id: "a", text, thoughts },
					{ kind: "tool", id: "t", title: "read", status: "completed" },
				],
			},
			{ id: "two", kind: "input", prompt: "Second", outputs: [] },
		],
		selectedNodeId: "one",
		dirty: true,
		template: { name: "Flow", repo: "", file: "", edited: true, extra: {} },
	};
}

describe("notebook save records", () => {
	it("splits a long output into parts and assembles it back", () => {
		const long = state("x".repeat(2 * part + 5), "y".repeat(part + 1));
		const records = notebookStateToRecords(long);
		expect(records[0].type).toBe("head");
		const parts = records.filter(
			(item) => item.type === "output" && item.output.kind === "assistant",
		);
		expect(parts).toHaveLength(3);
		// Every record passes the per-record bound on its own, as it does when
		// it arrives in a request.
		const wire = JSON.parse(JSON.stringify(records)) as unknown[];
		expect(notebookRecordsToState(wire.map(normalizeNotebookRecord))).toEqual(
			long,
		);
	});

	it("keeps an empty output, the mark of a running step", () => {
		const empty = state("");
		expect(notebookRecordsToState(notebookStateToRecords(empty))).toEqual(
			empty,
		);
	});

	it("groups records into bounded chunks without losing any", () => {
		const records = notebookStateToRecords(state("x".repeat(5 * part)));
		const chunks = chunkNotebookRecords(records, 2 * part);
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks.flat()).toEqual(records);
	});

	it("rejects a part over the bound, an orphan output and a save without head", () => {
		const records = notebookStateToRecords(state("answer"));
		expect(() =>
			normalizeNotebookRecord({
				type: "output",
				node: "one",
				output: {
					kind: "assistant",
					id: "a",
					text: "x".repeat(part + 1),
					thoughts: "",
				},
			}),
		).toThrow(/^Bad request:/);
		expect(() => normalizeNotebookRecord({ type: "other" })).toThrow(
			/^Bad request:/,
		);
		expect(() => notebookRecordsToState(records.slice(1))).toThrow(
			/must start with its head/,
		);
		expect(() =>
			notebookRecordsToState([
				records[0],
				{
					type: "output",
					node: "missing",
					output: { kind: "tool", id: "t", title: "x", status: "y" },
				},
			]),
		).toThrow(/output without node/);
	});
});
