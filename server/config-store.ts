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
 * config.json loading, validation, and access for the standalone ACP client.
 *
 * Mirrors the subset of the old plugin settings that a headless server needs.
 * Obsidian-only settings (floating window geometry, chat font size, export
 * templates, etc.) are intentionally omitted here — they belong to the UI
 * layer, added in a later phase. Secrets are never stored: agents reference an
 * env-var name (`apiKeyEnvVar`) resolved from process.env at spawn time.
 */
import { readFile } from "fs/promises";
import { resolve, isAbsolute } from "path";

/** A single environment variable passed to an agent process. */
export interface ConfigEnvVar {
	key: string;
	value: string;
}

/** One agent entry in config.json. */
export interface ConfigAgent {
	id: string;
	displayName: string;
	command: string;
	args: string[];
	env: ConfigEnvVar[];
	/**
	 * Name of the env var (resolved from process.env / .env) holding this
	 * agent's API key. Injected into the spawn env at launch. Omit for agents
	 * that set their key directly via `env`.
	 */
	apiKeyEnvVar?: string;
}

/** Full config.json shape. */
export interface StandaloneConfig {
	server: { port: number; projectDir: string; host?: string };
	defaultAgentId: string;
	nodePath: string;
	agents: Record<string, ConfigAgent>;
	customAgents: ConfigAgent[];
	permissions: { autoAllow: boolean };
	windows: { wslMode: boolean; wslDistribution: string };
}

/** Defaults applied when config.json is absent or partial. */
export const DEFAULT_CONFIG: StandaloneConfig = {
	server: { port: 4096, projectDir: "." },
	defaultAgentId: "pi",
	nodePath: "",
	agents: {
		pi: {
			id: "pi",
			displayName: "Pi",
			// Use the globally installed `pi-acp` binary directly (setup.sh
			// installs it): launches are instant and work offline, unlike `npx`.
			// `pi-acp` takes no flags.
			command: "pi-acp",
			args: [],
			env: [],
			apiKeyEnvVar: "PI_API_KEY",
		},
		hermes: {
			id: "hermes",
			displayName: "Hermes",
			// `hermes acp` is Hermes Agent's stdio ACP server. No apiKeyEnvVar:
			// Hermes reads its model and credentials from ~/.hermes/config.yaml.
			command: "hermes",
			args: ["acp"],
			env: [],
		},
	},
	customAgents: [],
	permissions: { autoAllow: false },
	windows: { wslMode: false, wslDistribution: "" },
};

/**
 * Built-in agents that are no longer shipped (trustant/trustant#331). Stored
 * configs and saved sessions may still name them.
 */
export const REMOVED_AGENT_IDS: readonly string[] = ["claude", "codex"];

/**
 * Stored `agents` with the removed built-ins dropped and the missing defaults
 * appended. WHY: a config.json written before a built-in existed would
 * otherwise hide it (Hermes), and one written before a built-in was removed
 * would keep offering an agent that can no longer start.
 */
function mergeAgents(
	stored: Record<string, ConfigAgent> | undefined,
): Record<string, ConfigAgent> {
	const agents: Record<string, ConfigAgent> = {};
	for (const [id, agent] of Object.entries(stored ?? {})) {
		if (!REMOVED_AGENT_IDS.includes(id)) agents[id] = agent;
	}
	for (const [id, agent] of Object.entries(DEFAULT_CONFIG.agents)) {
		if (!agents[id]) agents[id] = agent;
	}
	return agents;
}

/**
 * Deep-merge a partial parsed config over the defaults. Only known keys are
 * honored; stored `agents` override the defaults per id (see mergeAgents) and
 * `customAgents` fully replaces its default when present.
 */
function mergeConfig(raw: unknown): StandaloneConfig {
	const r = (raw ?? {}) as Partial<StandaloneConfig>;
	const config: StandaloneConfig = {
		server: { ...DEFAULT_CONFIG.server, ...(r.server ?? {}) },
		defaultAgentId: r.defaultAgentId ?? DEFAULT_CONFIG.defaultAgentId,
		nodePath: r.nodePath ?? DEFAULT_CONFIG.nodePath,
		agents: mergeAgents(r.agents),
		customAgents: r.customAgents ?? DEFAULT_CONFIG.customAgents,
		permissions: { ...DEFAULT_CONFIG.permissions, ...(r.permissions ?? {}) },
		windows: { ...DEFAULT_CONFIG.windows, ...(r.windows ?? {}) },
	};
	config.defaultAgentId = resolveAgentId(config, config.defaultAgentId);
	return config;
}

/**
 * Map the id of a removed built-in (a stored default, a saved session's agent,
 * a stale browser tab) to the default agent, so it starts Pi instead of
 * failing with "Unknown agent". Any other id is returned unchanged.
 */
export function resolveAgentId(
	config: StandaloneConfig,
	agentId: string,
): string {
	if (!REMOVED_AGENT_IDS.includes(agentId)) return agentId;
	if (findConfigAgent(config, agentId)) return agentId; // a custom agent
	const fallback = config.defaultAgentId;
	return fallback !== agentId && findConfigAgent(config, fallback)
		? fallback
		: DEFAULT_CONFIG.defaultAgentId;
}

/**
 * Load config.json from disk, applying defaults for any missing fields.
 * A missing file is not an error — the full default config is returned so the
 * client works out of the box.
 *
 * @param configPath absolute or cwd-relative path to config.json
 */
export async function loadConfig(configPath: string): Promise<StandaloneConfig> {
	const abs = isAbsolute(configPath)
		? configPath
		: resolve(process.cwd(), configPath);
	try {
		const text = await readFile(abs, "utf8");
		return mergeConfig(JSON.parse(text));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return mergeConfig({});
		}
		throw new Error(
			`Failed to load config from ${abs}: ${(err as Error).message}`,
		);
	}
}

/**
 * Look up an agent by id across built-in `agents` and `customAgents`.
 */
export function findConfigAgent(
	config: StandaloneConfig,
	agentId: string,
): ConfigAgent | null {
	return (
		config.agents[agentId] ??
		config.customAgents.find((a) => a.id === agentId) ??
		null
	);
}

/**
 * List all configured agents (built-ins first, then custom).
 */
export function listConfigAgents(config: StandaloneConfig): ConfigAgent[] {
	return [...Object.values(config.agents), ...config.customAgents];
}

/**
 * Resolve the working directory for agents: an absolute projectDir as-is, or a
 * relative one resolved against process.cwd().
 */
export function resolveProjectDir(config: StandaloneConfig): string {
	const dir = config.server.projectDir || ".";
	return isAbsolute(dir) ? dir : resolve(process.cwd(), dir);
}
