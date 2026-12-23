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

import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it } from "vitest";
import {
	managedModeBlockReason,
	managedSecretAccessBlockReason,
	modeToolSelection,
	readTrustantPromptMode,
	TRUSTANT_PROMPT_MODES,
	trustantModeSystemPrompt,
} from "../extensions/trustant-runtime";
import { routes, type RouteContext } from "../server/routes";
import { SessionHost } from "../server/session-host";
import {
	PROMPT_MODES,
	readPromptMode,
	writePromptMode,
} from "../web/session-config";

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "mode-")));

describe("mode policy", () => {
	const app = temp();
	const outside = temp();
	mkdirSync(join(app, "plans"));
	mkdirSync(join(app, "src"));
	symlinkSync(join(app, "src"), join(app, "plans", "link"));
	symlinkSync(join(app, "src", "gone.md"), join(app, "plans", "dangling.md"));
	const blocked = (
		mode: Parameters<typeof managedModeBlockReason>[0],
		tool: string,
		input: Record<string, unknown> = {},
	) => managedModeBlockReason(mode, tool, input, app) !== undefined;

	it("leaves Build as it was", () => {
		for (const tool of ["bash", "write", "edit", "mcp", "anything"]) {
			expect(blocked("build", tool, { path: "src/a.ts" })).toBe(false);
		}
	});

	it.each(["plan", "design", undefined] as const)(
		"%s reads but does not run or change anything",
		(mode) => {
			for (const tool of ["read", "grep", "find", "ls", "trustant_runtime_status"]) {
				expect(blocked(mode, tool, { path: "src" })).toBe(false);
			}
			for (const tool of [
				"bash",
				"shell",
				"trustant_runtime_redeploy",
				"mcp__openserverless__action_new",
				"a_tool_added_later",
			]) {
				expect(blocked(mode, tool)).toBe(true);
			}
			expect(blocked(mode, "write", { path: "src/a.ts" })).toBe(true);
			expect(blocked(mode, "mcp", { connect: "postgres" })).toBe(false);
			expect(blocked(mode, "mcp", { server: "postgres" })).toBe(false);
			expect(blocked(mode, "mcp", { tool: "openserverless_action_new" })).toBe(true);
			expect(
				blocked(mode, "mcp", { connect: "postgres", tool: "postgres_query" }),
			).toBe(true);
		},
	);

	it("Plan writes only Markdown files in plans/", () => {
		for (const path of ["plans/shop.md", "plans/a/b.md", join(app, "plans/x.md")]) {
			expect(blocked("plan", "write", { path })).toBe(false);
			expect(blocked("plan", "edit", { path })).toBe(false);
			expect(blocked("design", "write", { path })).toBe(true);
			expect(blocked(undefined, "write", { path })).toBe(true);
		}
		for (const path of [
			"plans/shop.ts",
			"plans",
			"plans.md",
			"README.md",
			"plans/../src/a.md",
			"plans/link/a.md",
			"plans/dangling.md",
			join(outside, "plans/a.md"),
			"",
			undefined,
		]) {
			expect(blocked("plan", "write", { path })).toBe(true);
		}
	});

	it("keeps env files out of the search tools", () => {
		const secret = (tool: string, input: Record<string, unknown>) =>
			managedSecretAccessBlockReason(tool, input, app) !== undefined;
		expect(secret("grep", { pattern: "KEY", path: ".env" })).toBe(true);
		expect(secret("grep", { pattern: "KEY", glob: ".env*" })).toBe(true);
		expect(secret("grep", { pattern: "KEY", glob: "**/{.env,x}" })).toBe(true);
		expect(secret("find", { pattern: ".env.production" })).toBe(true);
		expect(secret("grep", { pattern: "import.meta.env", path: "src" })).toBe(false);
		expect(secret("ls", { path: "src/environment" })).toBe(false);
	});
});

describe("mode tools", () => {
	const build = ["read", "bash", "edit", "write", "mcp"];

	it("restricts and then restores the Build tools", () => {
		const plan = modeToolSelection("plan", build, undefined);
		expect(plan.tools).toContain("grep");
		expect(plan.tools).not.toContain("bash");
		const design = modeToolSelection("design", plan.tools, plan.buildTools);
		expect(design.tools).not.toContain("write");
		expect(
			modeToolSelection("build", design.tools, design.buildTools),
		).toEqual({ tools: build, buildTools: undefined });
	});

	it("keeps a tool that appeared during a Plan turn", () => {
		const plan = modeToolSelection("plan", build, undefined);
		expect(
			modeToolSelection("build", [...plan.tools, "late"], plan.buildTools).tools,
		).toEqual([...build, "late"]);
	});
});

describe("mode state", () => {
	it("is Build without a file and unknown when damaged", () => {
		const dir = temp();
		const file = join(dir, "mode.json");
		expect(readTrustantPromptMode(undefined)).toBe("build");
		expect(readTrustantPromptMode(file)).toBe("build");
		for (const content of ["junk", "null", '{"mode":"root"}']) {
			writeFileSync(file, content);
			expect(readTrustantPromptMode(file)).toBeUndefined();
		}
		expect(trustantModeSystemPrompt(undefined)).toContain("only reading");
	});

	function setup(open = false) {
		const host = new SessionHost(
			{ windows: {}, permissions: {} } as never,
			"test",
			() => {},
		);
		const seen: unknown[] = [];
		const state = { open };
		const file = (
			host as unknown as { promptModeFile(): string }
		).promptModeFile();
		host.clientForSession = () =>
			({
				hasOpenPrompt: () => state.open,
				sendPrompt: async () => {
					seen.push(readTrustantPromptMode(file));
					return "end_turn";
				},
			}) as never;
		const prompt = (mode?: string) =>
			routes["POST /api/session/prompt"](
				{ host, store: {}, config: {} } as unknown as RouteContext,
				{ sessionId: "s", content: [], mode },
			);
		return { prompt, seen, state };
	}

	it("is written before each prompt, Build when missing", async () => {
		const { prompt, seen } = setup();
		await prompt("plan");
		await prompt("design");
		await prompt();
		expect(seen).toEqual(["plan", "design", "build"]);
		await expect(prompt("root")).rejects.toThrow(/^Bad request:/);
	});

	it("does not change under an open prompt", async () => {
		const { prompt, seen, state } = setup();
		await prompt("plan");
		state.open = true;
		await expect(prompt("build")).rejects.toThrow(/wait for the current answer/);
		await prompt("plan");
		expect(seen).toEqual(["plan", "plan"]);
	});
});

describe("mode preference", () => {
	it("matches the extension and is kept per application", () => {
		expect([...PROMPT_MODES]).toEqual([...TRUSTANT_PROMPT_MODES]);
		const data = new Map<string, string>();
		const storage = {
			getItem: (k: string) => data.get(k) ?? null,
			setItem: (k: string, v: string) => void data.set(k, v),
		};
		writePromptMode("/a", "plan", storage);
		expect(readPromptMode("/a", storage)).toBe("plan");
		expect(readPromptMode("/b", storage)).toBe("build");
		expect(readPromptMode("/a", null)).toBe("build");
	});
});
