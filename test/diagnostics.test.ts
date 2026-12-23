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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpClient } from "../src/acp/acp-client";
import { SessionHost } from "../server/session-host";
import { DEFAULT_CONFIG } from "../server/config-store";
import { AgentStderrLog, diagnostic, errorText } from "../server/diagnostics";
import { routes, type RouteContext } from "../server/routes";

let output = "";

beforeEach(() => {
	output = "";
	vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
		output += String(chunk);
		return true;
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("diagnostic lines", () => {
	it("writes a timestamped line with quoted values", () => {
		diagnostic("agent_exit", {
			code: null,
			signal: "SIGKILL",
			error: "a b",
		});
		expect(output).toMatch(
			/^\d{4}-\d\d-\d\dT[\d:.]+Z \[truacp\] agent_exit code=null signal=SIGKILL error="a b"\n$/,
		);
	});

	it("redacts credentials", () => {
		vi.stubEnv("OPENAI_API_KEY", "environment-key-1");
		diagnostic(
			"prompt_error",
			{
				error: 'bad environment-key-1 host-known {"api_key":"zzz"} Bearer abc.def sk-abcdefgh',
			},
			["host-known"],
		);
		for (const secret of [
			"environment-key-1",
			"host-known",
			"zzz",
			"abc.def",
			"abcdefgh",
		]) {
			expect(output).not.toContain(secret);
		}
	});

	it("includes the agent's explanation of a JSON-RPC error", () => {
		const error = Object.assign(new Error("Internal error"), {
			data: { details: "pi failed" },
		});
		expect(errorText(error)).toContain("pi failed");
	});

	it("joins stderr chunks and keeps the source label", () => {
		const log = new AgentStderrLog("pi", () => ["split-secret"]);
		log.push("[pi-acp] retry_start\n[pi] split-");
		log.push("secret\nplain\nlast");
		log.flush();
		expect(output).toContain("Z [pi-acp] retry_start\n");
		expect(output).toContain("Z [pi] [REDACTED]\n");
		expect(output).toContain("Z [agent:pi] plain\n");
		expect(output).toContain("Z [agent:pi] last\n");
	});
});

describe("agent process", () => {
	function start(script: string): Promise<unknown> {
		const config = structuredClone(DEFAULT_CONFIG);
		config.agents.hermes.command = process.execPath;
		config.agents.hermes.args = ["-e", script];
		const host = new SessionHost(config, "test", () => {});
		// The stub never answers initialize; only its end is of interest.
		return host.initialize("hermes", process.cwd()).catch(() => undefined);
	}

	it("records stderr and an unexpected exit", async () => {
		void start("console.error('boom'); process.exitCode = 7");
		await vi.waitFor(
			() => {
				expect(output).toContain("[agent:hermes] boom");
				expect(output).toMatch(
					/agent_exit_UNEXPECTED agent=hermes code=7/,
				);
			},
			{ timeout: 8000 },
		);
	}, 10000);
});

describe("prompt outcome", () => {
	function context(sendPrompt: () => Promise<string>, open = false) {
		return {
			host: {
				clientForSession: () => ({
					sendPrompt,
					hasOpenPrompt: () => open,
				}),
				setPromptMode: () => "build",
				diagnostic,
			},
		} as unknown as RouteContext;
	}
	const body = {
		sessionId: "s1",
		content: [{ type: "text", text: "private words" }],
	} as never;
	const prompt = routes["POST /api/session/prompt"];

	it("records normal, interrupted and abnormal ends, never the prompt", async () => {
		await prompt(
			context(async () => "end_turn"),
			body,
		);
		expect(output).toContain("prompt_start session=s1");
		expect(output).toContain("prompt_end session=s1 stopReason=end_turn");
		await prompt(
			context(async () => "cancelled"),
			body,
		);
		expect(output).toContain("prompt_INTERRUPTED");
		await prompt(
			context(async () => "max_tokens"),
			body,
		);
		expect(output).toContain("prompt_end_ABNORMAL");
		expect(output).not.toContain("private words");
	});

	it("records an error and a concurrent prompt, and still throws", async () => {
		await expect(
			prompt(
				context(async () => {
					throw new Error("Agent is already processing");
				}, true),
				body,
			),
		).rejects.toThrow("already processing");
		expect(output).toContain("concurrent_prompt session=s1");
		expect(output).toMatch(/prompt_error .*already processing/);
	});
});

describe("replaced agent", () => {
	it("records that a browser replaced an agent answering a prompt", async () => {
		vi.spyOn(AcpClient.prototype, "initialize").mockResolvedValue(
			{} as never,
		);
		vi.spyOn(AcpClient.prototype, "isInitialized").mockReturnValue(true);
		vi.spyOn(AcpClient.prototype, "hasOpenPrompt").mockReturnValue(true);
		const host = new SessionHost(DEFAULT_CONFIG, "test", () => {});
		await host.initialize("pi", process.cwd());
		expect(output).not.toContain("agent_replaced");
		await host.initialize("pi", process.cwd());
		expect(output).toContain("agent_replaced_DURING_PROMPT agent=pi by=pi");
	});
});
