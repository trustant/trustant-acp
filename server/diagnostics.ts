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
 * Diagnostic events on stderr. Trustant copies this process' stderr to
 * `$WORKSPACE_DIR/truacp.err`, which explains why a run stopped
 * (trustant/trustant#338). One line per event:
 *
 *   <ISO time> [source] <event> key=value …
 *
 * Never pass prompts, replies, tool output or environment values here.
 */
import { format } from "node:util";
import { redactSensitiveText } from "./redaction";

export type DiagnosticFields = Record<
	string,
	string | number | boolean | null | undefined
>;

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|API_?KEY/i;

/** Credentials this process holds: a provider may quote one in an error. */
function environmentSecrets(): string[] {
	return Object.entries(process.env)
		.filter(([name, value]) => SECRET_NAME.test(name) && value)
		.map(([, value]) => value as string)
		.filter((value) => value.length >= 8);
}

export function redactDiagnostic(
	text: string,
	secrets: readonly string[] = [],
): string {
	return redactSensitiveText(text, [...secrets, ...environmentSecrets()])
		.replace(/\b(Bearer\s+)[^\s"',;]+/gi, "$1[REDACTED]")
		.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "[REDACTED]");
}

function formatFields(fields: DiagnosticFields): string {
	return Object.entries(fields)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) =>
			typeof value === "string" && !/^[\w./:@-]+$/.test(value)
				? ` ${key}=${JSON.stringify(value)}`
				: ` ${key}=${value}`,
		)
		.join("");
}

function write(line: string): void {
	process.stderr.write(`${new Date().toISOString()} ${line}\n`);
}

/** Record one TruACP event. */
export function diagnostic(
	event: string,
	fields: DiagnosticFields = {},
	secrets: readonly string[] = [],
): void {
	// Redact each value before quoting: escaped quotes hide `"key":"value"`.
	const safe = Object.fromEntries(
		Object.entries(fields).map(([key, value]) => [
			key,
			typeof value === "string"
				? redactDiagnostic(value, secrets)
				: value,
		]),
	);
	write(`[truacp] ${event}${formatFields(safe)}`);
}

export function errorText(error: unknown): string {
	if (error instanceof Error) {
		// JSON-RPC errors carry the agent's own explanation in `data`.
		const data = (error as { data?: unknown }).data;
		const details =
			data === undefined || data === null
				? ""
				: ` data=${typeof data === "string" ? data : JSON.stringify(data)}`;
		return `${error.name}: ${error.message}${details}`;
	}
	if (error && typeof error === "object") return JSON.stringify(error);
	return String(error);
}

/**
 * Collects an agent's stderr into whole lines (a chunk may end inside one, or
 * inside a secret). pi-acp labels its lines `[pi-acp]` and those of pi `[pi]`;
 * any other line is labelled with the agent id.
 */
export class AgentStderrLog {
	private rest = "";

	constructor(
		private readonly agentId: string,
		private readonly secrets: () => readonly string[] = () => [],
	) {}

	push(chunk: string): void {
		const lines = (this.rest + chunk).split(/\r?\n/);
		this.rest = lines.pop() ?? "";
		if (this.rest.length > 16384) {
			lines.push(this.rest);
			this.rest = "";
		}
		for (const line of lines) this.line(line);
	}

	flush(): void {
		this.line(this.rest);
		this.rest = "";
	}

	private line(line: string): void {
		if (!line.trim()) return;
		const text = redactDiagnostic(line, this.secrets());
		write(
			/^\[(?:pi-acp|pi)\] /.test(text)
				? text
				: `[agent:${this.agentId}] ${text}`,
		);
	}
}

/** Log what ends this process, without changing how it ends. */
export function installProcessDiagnostics(): void {
	// The monitor event sees uncaught exceptions and unhandled rejections;
	// Node still prints the stack to stderr and exits with code 1.
	process.on("uncaughtExceptionMonitor", (error, origin) => {
		diagnostic("crash", { origin, error: errorText(error) });
	});
	// The ACP layer reports its errors with console.error/warn: same stream,
	// so the same redaction.
	const print = (...args: unknown[]): void => {
		process.stderr.write(`${redactDiagnostic(format(...args))}\n`);
	};
	console.error = print;
	console.warn = print;
	process.on("exit", (code) => diagnostic("process_exit", { code }));
	// stderr is a pipe to Trustant: losing its reader must not end TruACP.
	process.stderr.on("error", () => {});
	process.stdout.on("error", () => {});
}
