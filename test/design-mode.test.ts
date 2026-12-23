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

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it, vi } from "vitest";
import {
	designProblem,
	managedModeBlockReason,
	modeToolSelection,
	saveDesign,
	trustantModeSystemPrompt,
} from "../extensions/trustant-runtime";
import { listDesigns } from "../server/designs";
import { readFigmaResult } from "../web/attachments";
import { requestFigmaCode } from "../web/figma-bridge";

const node = (extra: object = {}) => ({ type: "rect", width: 10, height: 10, ...extra });
const design = (children: unknown[] = [], extra: object = {}) => ({
	id: "shop",
	name: "Shop",
	screens: [
		{ id: "home", name: "Home", width: 390, height: 844, layout: { direction: "column", gap: 8, padding: [1, 2, 3, 4] }, children },
		{ id: "cart", name: "Cart", width: 390, height: 844 },
	],
	...extra,
});

describe("prototype format", () => {
	it("accepts every node type", () => {
		expect(
			designProblem(
				design([
					{ type: "text", text: "Hi", fontSize: 24, fontWeight: 600, color: "#111", textAlign: "center", width: "fill", linkTo: "cart" },
					{ type: "frame", layout: { direction: "row", justify: "between", align: "center", padding: 8 }, width: "fill", radius: 8, children: [node()] },
					{ type: "ellipse", width: 4, height: 4, fill: "#11223344", stroke: "#000", strokeWidth: 0 },
					{ type: "svg", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0"/></svg>', width: 24, height: 24 },
				]),
			),
		).toBeUndefined();
	});

	it.each([
		[design([node({ fill: "red" })]), "screens[0].children[0].fill"],
		[design([node({ colour: "#fff" })]), "children[0].colour is not a field of rect"],
		[design([node({ linkTo: "gone" })]), "children[0].linkTo"],
		[design([{ type: "rect", width: 1 }]), "children[0].height is required"],
		[design([{ type: "toString" }]), "children[0].type must be one of"],
		[design([{ type: "frame", width: 9, height: 9, children: [node({ width: "fill" })] }]), "children[0].children[0].width can be fill only"],
		[design([node({ width: Number.NaN })]), "children[0].width"],
		[design([{ type: "svg", svg: "<svg><script>x</script></svg>" }]), "children[0].svg"],
		[design([{ type: "svg", svg: '<svg><a href="x"/></svg>' }]), "children[0].svg"],
		[design([null]), "children[0] must be an object"],
		[design([], { id: "../x" }), "id must be kebab-case"],
		[design([], { screens: [] }), "at least one screen"],
		[design(Array(1501).fill(node())), "more than 1500 nodes"],
	])("names what is wrong (%#)", (value, message) => {
		expect(designProblem(value as never)).toContain(message);
	});

	it("limits the depth", () => {
		let deep: object = node();
		for (let i = 0; i < 20; i++) deep = { type: "frame", width: 9, height: 9, children: [deep] };
		expect(designProblem(design([deep]))).toMatch(/at most 16 levels/);
	});
});

describe("saving a prototype", () => {
	it("writes a new revision each time, readable by the chat", () => {
		const app = realpathSync(mkdtempSync(join(tmpdir(), "save-")));
		expect(saveDesign(app, design()).revision).toBe(1);
		expect(saveDesign(app, design())).toEqual({ path: "design/shop/design.json", revision: 2 });
		expect(JSON.parse(readFileSync(join(app, "design/shop/design.json"), "utf8"))).toMatchObject({ version: 1, id: "shop", revision: 2 });
		expect(listDesigns(app)).toMatchObject([{ id: "shop", revision: 2, drawn: false, screens: ["Home", "Cart"] }]);
		expect(() => saveDesign(app, design([node({ fill: 1 })]))).toThrow(/not saved: screens\[0\]/);
	});

	it("does not follow a linked folder", () => {
		const app = realpathSync(mkdtempSync(join(tmpdir(), "save-")));
		const outside = realpathSync(mkdtempSync(join(tmpdir(), "out-")));
		mkdirSync(join(app, "design"));
		symlinkSync(outside, join(app, "design", "shop"));
		expect(() => saveDesign(app, design())).toThrow(/symbolic link/);
	});

	it("belongs to Design only", () => {
		const tool = "trustant_design_save";
		const blocked = (mode: "plan" | "design" | "build") =>
			managedModeBlockReason(mode, tool, {}, tmpdir()) !== undefined;
		expect([blocked("plan"), blocked("design"), blocked("build")]).toEqual([true, false, true]);
		const build = modeToolSelection("build", ["read", "bash", tool], undefined);
		expect(build.tools).toEqual(["read", "bash"]);
		const inDesign = modeToolSelection("design", ["read", "bash", tool], undefined);
		expect(inDesign.tools).toContain(tool);
		expect(modeToolSelection("build", inDesign.tools, inDesign.buildTools).tools).toEqual(["read", "bash"]);
		expect(trustantModeSystemPrompt("design")).toContain("linkTo?");
		expect(trustantModeSystemPrompt("build")).not.toContain("linkTo?");
	});
});

describe("Figma plugin exchange", () => {
	it("reads the file the plugin saves and refuses others", () => {
		const file = { format: "trustant-figma-result", version: 1, design: { id: "shop", name: "Shop" }, screens: [{ name: "Home", png: "iVBORw0KGgoAAA" }] };
		expect(readFigmaResult(JSON.stringify(file))).toMatchObject({ kind: "prototype", name: "Shop", images: [{ name: "Home", mimeType: "image/png" }] });
		for (const bad of ["x", "null", "{}", JSON.stringify({ ...file, version: 2 }), JSON.stringify({ ...file, screens: [{ png: "PHN2Zz4" }] })]) {
			expect(() => readFigmaResult(bad)).toThrow(/not a file saved/);
		}
	});

	it("takes the code from the framing page only", async () => {
		const listeners = new Set<(event: unknown) => void>();
		const parent = { postMessage: vi.fn() };
		const win = {
			parent,
			addEventListener: (_: string, f: never) => listeners.add(f),
			removeEventListener: (_: string, f: never) => listeners.delete(f),
		} as unknown as Window;
		const emit = (source: unknown, data: unknown) =>
			[...listeners].forEach((f) => f({ source, data }));
		const code = requestFigmaCode(win);
		expect(parent.postMessage).toHaveBeenCalledWith({ type: "trustant-figma", action: "code" }, "*");
		emit({}, { type: "trustant-figma-code", code: "EVIL" });
		emit(parent, { type: "trustant-figma-code", code: "ABCD-EFGH" });
		await expect(code).resolves.toBe("ABCD-EFGH");
		expect(listeners.size).toBe(0);
		const failed = requestFigmaCode(win);
		emit(parent, { type: "trustant-figma-code", error: "The application is not open" });
		await expect(failed).rejects.toThrow("not open");
	});
});
