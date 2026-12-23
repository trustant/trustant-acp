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
import { describe, expect, it } from "vitest";
import {
	designProblem,
	managedModeBlockReason,
	modelThinks,
	modeToolSelection,
	saveDesign,
	trustantModeSystemPrompt,
} from "../extensions/trustant-runtime";
import { listDesigns, readDesign } from "../server/designs";
import {
	designAttachment,
	designSelection,
	promptWithAttachments,
	withAttachment,
	type Attachment,
} from "../web/attachments";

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
		[design([node({ linkTo: "No Id" })]), "children[0].linkTo"],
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
	it("adds designs to a page one at a time", () => {
		const app = realpathSync(mkdtempSync(join(tmpdir(), "save-")));
		const [home, cart] = design([node({ linkTo: "cart" })]).screens;
		const saved = () => JSON.parse(readFileSync(join(app, "design/shop/design.json"), "utf8"));
		expect(saveDesign(app, design([], { screens: [home] }))).toEqual({
			path: "design/shop/design.json", revision: 1, screens: ["home"], missing: ["cart"],
		});
		expect(saveDesign(app, design([], { screens: [cart] }))).toMatchObject({ revision: 2, screens: ["home", "cart"], missing: [] });
		expect(saved()).toMatchObject({ version: 1, id: "shop", revision: 2 });
		expect(listDesigns(app)).toMatchObject([{ id: "shop", revision: 2, screens: [{ id: "home", name: "Home" }, { id: "cart", name: "Cart" }] }]);

		// A later turn changes one design and drops the other.
		expect(saveDesign(app, design([], { screens: [{ ...home, name: "Start" }], removeScreens: ["cart"] }))).toMatchObject({ revision: 3, screens: ["home"] });
		expect(saved().screens[0].name).toBe("Start");
		expect(() => saveDesign(app, design([node({ fill: 1 })]))).toThrow(/not saved: screens\[0\]/);
		for (let i = 0; i < 8; i++) saveDesign(app, design([], { screens: [{ ...cart, id: `s${i}` }] }));
		expect(() => saveDesign(app, design([], { screens: [{ ...cart, id: "s9" }] }))).toThrow(/saved before: screens: at most 9/);
	});

	it("accepts a screen as text or with a type, and says where padding goes", () => {
		const app = realpathSync(mkdtempSync(join(tmpdir(), "save-")));
		const [home] = design().screens;
		expect(saveDesign(app, design([], { screens: [JSON.stringify({ ...home, type: "frame" })] })).screens).toEqual(["home"]);
		expect(saveDesign(app, design([], { screens: [`${JSON.stringify(home)}]}`] })).screens).toEqual(["home"]);
		expect(() => saveDesign(app, design([], { screens: [`${JSON.stringify(home)}, {}`] }))).toThrow(/not valid JSON/);
		expect(() => saveDesign(app, design([], { screens: ["{\"id\":"] }))).toThrow(/screens\[0\] is a text and not valid JSON/);
		expect(designProblem(design([{ type: "frame", width: 9, height: 9, padding: 4 }]))).toBe("screens[0].children[0].padding belongs in screens[0].children[0].layout");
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

describe("designs in a Build message", () => {
	const app = realpathSync(mkdtempSync(join(tmpdir(), "use-")));
	saveDesign(app, design());
	const transport = { readDesign: async (id: string) => readDesign(app, id) };
	const added = async (id: string, designs?: string[]): Promise<Attachment> => ({
		...(await designAttachment(transport, { page: "shop", designs })),
		id,
	});

	it("carries only the selected designs, as text", async () => {
		const one = await added("a", ["cart"]);
		expect(one).toMatchObject({ kind: "prototype", name: "Shop: Cart", images: [] });
		expect(JSON.parse(one.design?.text ?? "").screens.map((s: { id: string }) => s.id)).toEqual(["cart"]);
		const [part] = promptWithAttachments("Implement it", [one], false);
		expect(part).toMatchObject({ type: "text" });
		expect(JSON.stringify(part)).toContain("A layout is a flexbox");
		expect((await added("b")).name).toBe("Shop: Home, Cart");
		await expect(added("c", ["gone"])).rejects.toThrow("no longer on Shop");
	});

	it("replaces the earlier selection of the same page", async () => {
		const image: Attachment = { id: "i", kind: "image", name: "x.png", images: [] };
		const list = withAttachment([image, await added("a", ["home"])], await added("b", ["cart"]));
		expect(list.map((a) => a.id)).toEqual(["i", "b"]);
		const full = Array.from({ length: 10 }, (_, i) => ({ ...image, id: `${i}` }));
		expect(withAttachment(full, image)).toBe(full);
	});

	it("reads only the message of the Designs tab", () => {
		const selection = [{ page: "shop", designs: ["home"] }];
		expect(designSelection({ type: "trustant-use-designs", selection })).toEqual(selection);
		for (const other of [null, "x", { type: "other", selection }, { type: "trustant-use-designs", selection: "x" }]) {
			expect(designSelection(other)).toBeNull();
		}
		expect(designSelection({ type: "trustant-use-designs", selection: [null, { page: "a" }] })).toEqual([]);
	});
});

describe("saving what models often send", () => {
	const save = (screen: unknown) => {
		const workspace = realpathSync(mkdtempSync(join(tmpdir(), "design-")));
		const saved = saveDesign(workspace, { id: "shop", name: "Shop", screens: [screen] });
		return JSON.parse(readFileSync(join(workspace, saved.path), "utf8")).screens[0];
	};
	const home = { id: "home", name: "Home", width: 390, height: 844 };

	it("puts misplaced layout and shape fields where they belong", () => {
		const screen = save({
			...home,
			direction: "column",
			gap: 4,
			children: [
				{ type: "frame", gap: 9, layout: { direction: "row", gap: 2, radius: 6, fill: "#fff" }, children: [] },
				{ type: "ellipse", width: 4, height: 4, radius: 2 },
			],
		});
		expect(screen.layout).toEqual({ direction: "column", gap: 4 });
		expect(screen.direction).toBeUndefined();
		expect(screen.children[0]).toMatchObject({ layout: { direction: "row", gap: 2 }, radius: 6, fill: "#fff" });
		expect(screen.children[0].gap).toBeUndefined();
		expect(screen.children[1].radius).toBeUndefined();
	});

	it("accepts a list in the list, and still refuses unknown fields", () => {
		expect(save([home]).id).toBe("home");
		expect(() => save({ ...home, children: [node({ colour: "#fff" })] })).toThrow("colour is not a field");
		expect(() => save({ ...home, children: [null] })).toThrow("must be an object");
	});
});

describe("low thinking in Design", () => {
	const ollama = { id: "m", provider: "ollama", baseUrl: "http://localhost:11434/v1" };
	const shows = (capabilities: string[], status = 200) =>
		(async () => new Response(JSON.stringify({ capabilities }), { status })) as typeof fetch;

	it("needs a model known to think", async () => {
		expect(await modelThinks(ollama, shows(["tools", "thinking"]))).toBe(true);
		expect(await modelThinks(ollama, shows(["tools"]))).toBe(false);
		expect(await modelThinks(ollama, shows(["thinking"], 404))).toBe(false);
		expect(await modelThinks(undefined)).toBe(false);
	});

	it("asks nobody but Ollama", async () => {
		const never = (() => {
			throw new Error("asked");
		}) as typeof fetch;
		expect(await modelThinks({ id: "m", provider: "openai", baseUrl: "https://x/v1" }, never)).toBe(false);
		expect(await modelThinks({ id: "m", provider: "openai", reasoning: true }, never)).toBe(true);
	});
});
