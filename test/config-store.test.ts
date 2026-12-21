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

import { mkdtemp, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it } from "vitest";
import {
	buildAgentConfig,
	isAgentAvailable,
	resolveLocalBin,
} from "../server/acp-host";
import {
	DEFAULT_CONFIG,
	findConfigAgent,
	listConfigAgents,
	loadConfig,
	resolveAgentId,
} from "../server/config-store";

async function loadStored(stored: unknown) {
	const dir = await mkdtemp(join(tmpdir(), "config-store-"));
	const file = join(dir, "config.json");
	await writeFile(file, JSON.stringify(stored));
	return loadConfig(file);
}

const agent = (id: string, command = id) => ({
	id,
	displayName: id,
	command,
	args: [],
	env: [],
});

describe("built-in agents", () => {
	it("ships Pi (default) and Hermes, in that order", async () => {
		const config = await loadConfig(join(tmpdir(), "no-such-config.json"));
		expect(listConfigAgents(config).map((a) => a.id)).toEqual([
			"pi",
			"hermes",
		]);
		expect(config.defaultAgentId).toBe("pi");
	});

	it("starts Hermes as `hermes acp` with no API key and no login", () => {
		const hermes = DEFAULT_CONFIG.agents.hermes;
		expect(hermes).toEqual({
			id: "hermes",
			displayName: "Hermes",
			command: "hermes",
			args: ["acp"],
			env: [],
		});
		const spawn = buildAgentConfig(hermes, "/tmp");
		expect(spawn.args).toEqual(["acp"]);
		expect(spawn.apiKey).toBeUndefined();
		expect(spawn.piLaunch).toBeUndefined();
	});

	it("keeps the repo config.json in step with the defaults", async () => {
		const config = await loadConfig(join(process.cwd(), "config.json"));
		expect(Object.keys(config.agents)).toEqual(["pi", "hermes"]);
		expect(config.agents.hermes).toEqual(DEFAULT_CONFIG.agents.hermes);
	});
});

describe("stored config migration", () => {
	it("adds Hermes to a stored config that lacks it, keeping stored entries", async () => {
		const config = await loadStored({
			agents: { pi: agent("pi", "my-pi-acp") },
		});
		expect(Object.keys(config.agents)).toEqual(["pi", "hermes"]);
		expect(config.agents.pi.command).toBe("my-pi-acp");
		expect(config.agents.hermes).toEqual(DEFAULT_CONFIG.agents.hermes);
	});

	it("drops stored Claude Code and Codex agents", async () => {
		const config = await loadStored({
			agents: {
				claude: agent("claude", "claude-agent-acp"),
				codex: agent("codex", "npx"),
				pi: agent("pi", "pi-acp"),
			},
		});
		expect(Object.keys(config.agents)).toEqual(["pi", "hermes"]);
		expect(findConfigAgent(config, "claude")).toBeNull();
		expect(findConfigAgent(config, "codex")).toBeNull();
	});

	it.each(["claude", "codex"])(
		"falls back to pi when defaultAgentId is %s",
		async (id) => {
			const config = await loadStored({
				defaultAgentId: id,
				agents: { [id]: agent(id) },
			});
			expect(config.defaultAgentId).toBe("pi");
			expect(findConfigAgent(config, config.defaultAgentId)).not.toBeNull();
		},
	);

	it("maps a saved session's removed agent to the default agent", async () => {
		const config = await loadStored({ defaultAgentId: "hermes" });
		expect(resolveAgentId(config, "claude")).toBe("hermes");
		expect(resolveAgentId(config, "codex")).toBe("hermes");
		expect(resolveAgentId(config, "pi")).toBe("pi");
		expect(resolveAgentId(config, "unknown")).toBe("unknown");
	});

	it("keeps a custom agent that reuses a removed id", async () => {
		const config = await loadStored({
			defaultAgentId: "codex",
			customAgents: [agent("codex", "my-codex")],
		});
		expect(config.defaultAgentId).toBe("codex");
		expect(resolveAgentId(config, "codex")).toBe("codex");
	});
});

describe("resolveLocalBin", () => {
	it("uses ~/.local/bin for a bare command installed there", async () => {
		const bin = await mkdtemp(join(tmpdir(), "local-bin-"));
		await writeFile(join(bin, "hermes"), "");
		expect(resolveLocalBin("hermes", bin)).toBe(join(bin, "hermes"));
		expect(resolveLocalBin("absent", bin)).toBe("absent");
		expect(resolveLocalBin("/usr/bin/hermes", bin)).toBe("/usr/bin/hermes");
	});
});

describe("isAgentAvailable", () => {
	it("reports Hermes available only once its launcher is installed", async () => {
		const bin = await mkdtemp(join(tmpdir(), "local-bin-"));
		const hermes = { id: "hermes", command: "hermes" };
		expect(isAgentAvailable(hermes, bin)).toBe(false);
		expect(isAgentAvailable({ id: "pi", command: "pi-acp" }, bin)).toBe(true);
		await writeFile(join(bin, "hermes"), "");
		expect(isAgentAvailable(hermes, bin)).toBe(true);
	});
});
