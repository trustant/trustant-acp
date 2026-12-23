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


import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
	HeaderSelect,
	nextIndex,
	placeMenu,
	typeAheadIndex,
} from "../web/HeaderSelect";

const options = [
	{ value: "", label: "Select agent" },
	{ value: "pi", label: "Pi" },
];

function render(props: { value: string; disabled?: boolean }): string {
	return renderToStaticMarkup(
		React.createElement(HeaderSelect, {
			options,
			onChange: vi.fn(),
			label: "Agent",
			className: "agent-select",
			placeholder: "None",
			...props,
		}),
	);
}

describe("HeaderSelect", () => {
	it("renders a closed, labelled picker with the current option", () => {
		const markup = render({ value: "pi" });
		expect(markup).toContain('class="header-select agent-select"');
		expect(markup).toContain('role="combobox"');
		expect(markup).toContain('aria-label="Agent"');
		expect(markup).toContain('aria-expanded="false"');
		expect(markup).toContain(">Pi</span>");
		// Native selects would bring back the unstyled system menu (#334).
		expect(markup).not.toContain("<select");
		expect(markup).not.toContain('role="listbox"');
	});

	it("shows an empty-valued option, or the placeholder when unknown", () => {
		expect(render({ value: "" })).toContain(">Select agent</span>");
		expect(render({ value: "gone" })).toContain(">None</span>");
	});

	it("can be disabled", () => {
		expect(render({ value: "pi", disabled: true })).toContain("disabled");
	});
});

describe("nextIndex", () => {
	it("moves and stops at the ends", () => {
		expect(nextIndex("ArrowDown", 0, 3)).toBe(1);
		expect(nextIndex("ArrowDown", 2, 3)).toBe(2);
		expect(nextIndex("ArrowUp", 0, 3)).toBe(0);
		expect(nextIndex("Home", 2, 3)).toBe(0);
		expect(nextIndex("End", 0, 3)).toBe(2);
	});

	it("ignores other keys and empty lists", () => {
		expect(nextIndex("a", 0, 3)).toBeNull();
		expect(nextIndex("ArrowDown", 0, 0)).toBeNull();
	});
});

describe("typeAheadIndex", () => {
	const labels = ["GPT 5", "Gemma", "Qwen", "GPT 6"];

	it("cycles through the rows with the same first letter", () => {
		expect(typeAheadIndex(labels, "g", 0)).toBe(1);
		expect(typeAheadIndex(labels, "gg", 1)).toBe(3);
		expect(typeAheadIndex(labels, "g", 3)).toBe(0);
	});

	it("narrows with a longer text and keeps a row that still matches", () => {
		expect(typeAheadIndex(labels, "gp", 0)).toBe(0);
		expect(typeAheadIndex(labels, "gpt 6", 0)).toBe(3);
		expect(typeAheadIndex(labels, "x", 0)).toBe(-1);
	});
});

describe("placeMenu", () => {
	const viewport = { width: 400, height: 300 };
	const menu = (width: number, height = 90) => ({ width, height });

	it("opens above a button at the bottom of the page", () => {
		const button = { left: 10, top: 260, bottom: 290 };
		expect(placeMenu(button, menu(100), viewport)).toEqual({
			left: 10,
			top: 166,
			maxHeight: 248,
		});
		// Longer than the room above: it fills it and scrolls.
		expect(placeMenu(button, menu(100, 900), viewport).top).toBe(8);
	});

	it("opens under the button", () => {
		expect(placeMenu({ left: 50, top: 10, bottom: 40 }, menu(200), viewport)).toEqual({
			left: 50,
			top: 44,
			maxHeight: 248,
		});
	});

	it("stays inside a narrow panel", () => {
		expect(placeMenu({ left: 300, top: 10, bottom: 40 }, menu(200), viewport).left).toBe(192);
		expect(placeMenu({ left: 300, top: 10, bottom: 40 }, menu(600), viewport).left).toBe(8);
	});
});
