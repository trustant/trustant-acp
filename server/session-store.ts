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
 * Filesystem-backed session persistence for the standalone client.
 *
 * Replaces the plugin's SessionStorage (which stored metadata in Obsidian
 * settings and messages via the vault adapter). Here both live on disk under a
 * data directory:
 *   <dataDir>/sessions.json          — metadata index (SavedSessionInfo[])
 *   <dataDir>/sessions/<id>.json     — per-session message history
 *
 * Message Date fields are serialized to ISO strings on write and rehydrated to
 * Date on read, matching the plugin's on-disk format (version: 1).
 */
import {
	appendFile,
	readFile,
	rename,
	writeFile,
	mkdir,
	rm,
} from "fs/promises";
import { join, isAbsolute, resolve } from "path";
import type { ChatMessage, MessageContent } from "../src/types/chat";
import type { SavedSessionInfo } from "../src/types/session";
import type {
	NotebookRecord,
	NotebookSessionState,
} from "../src/types/notebook";
import {
	chunkNotebookRecords,
	normalizeNotebookRecord,
	normalizeNotebookSessionState,
	notebookRecordsToState,
	notebookStateToRecords,
} from "../src/services/notebook";

/** Maximum number of saved sessions to keep (mirrors the plugin). */
const MAX_SAVED_SESSIONS = 50;

interface SessionMessagesFile {
	version: number;
	sessionId: string;
	agentId: string;
	messages: Array<{
		id: string;
		role: "user" | "assistant";
		content: MessageContent[];
		timestamp: string;
	}>;
	savedAt: string;
}

export class SessionStore {
	private readonly dataDir: string;
	private readonly indexPath: string;
	private readonly sessionsDir: string;
	private readonly notebooksDir: string;

	/** Serializes index writes to avoid lost updates under concurrency. */
	private writeLock: Promise<void> = Promise.resolve();
	private readonly notebookWriteLocks = new Map<string, Promise<void>>();
	/** The save in progress of each session: appends must name it. */
	private readonly notebookSaves = new Map<string, string>();
	/**
	 * The save each sidecar on disk was committed by, and its node ids: what a
	 * later append of changes must name and may refer to. In memory only, so
	 * after a restart the first save of a session is a full one.
	 */
	private readonly notebookCommitted = new Map<
		string,
		{ saveId: string; nodes: Set<string> }
	>();
	private notebookSaveSeq = 0;

	constructor(dataDir: string) {
		this.dataDir = isAbsolute(dataDir)
			? dataDir
			: resolve(process.cwd(), dataDir);
		this.indexPath = join(this.dataDir, "sessions.json");
		this.sessionsDir = join(this.dataDir, "sessions");
		this.notebooksDir = join(this.dataDir, "notebooks");
	}

	// ---- metadata index ----------------------------------------------------

	private async readIndex(): Promise<SavedSessionInfo[]> {
		try {
			const text = await readFile(this.indexPath, "utf8");
			const parsed = JSON.parse(text);
			return Array.isArray(parsed) ? (parsed as SavedSessionInfo[]) : [];
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw err;
		}
	}

	private async writeIndex(sessions: SavedSessionInfo[]): Promise<void> {
		await mkdir(this.dataDir, { recursive: true });
		await writeFile(this.indexPath, JSON.stringify(sessions, null, 2));
	}

	/** Run a read-modify-write of the index under the lock. */
	private mutateIndex(
		fn: (sessions: SavedSessionInfo[]) => SavedSessionInfo[],
	): Promise<void> {
		this.writeLock = this.writeLock.then(async () => {
			const current = await this.readIndex();
			await this.writeIndex(fn(current));
		});
		return this.writeLock;
	}

	/** Insert or update a session's metadata (newest-first, capped). */
	async saveSession(info: SavedSessionInfo): Promise<void> {
		await this.mutateIndex((sessions) => {
			const next = [...sessions];
			const idx = next.findIndex((s) => s.sessionId === info.sessionId);
			if (idx >= 0) {
				next[idx] = info;
			} else {
				next.unshift(info);
				if (next.length > MAX_SAVED_SESSIONS) next.pop();
			}
			return next;
		});
	}

	/** List sessions filtered by agentId/cwd, newest-first. */
	async getSavedSessions(
		agentId?: string,
		cwd?: string,
	): Promise<SavedSessionInfo[]> {
		let sessions = await this.readIndex();
		if (agentId) sessions = sessions.filter((s) => s.agentId === agentId);
		if (cwd) sessions = sessions.filter((s) => s.cwd === cwd);
		return [...sessions].sort(
			(a, b) =>
				new Date(b.updatedAt).getTime() -
				new Date(a.updatedAt).getTime(),
		);
	}

	/** Delete a session's metadata and its message history file. */
	async deleteSession(sessionId: string): Promise<void> {
		await this.mutateIndex((sessions) =>
			sessions.filter((s) => s.sessionId !== sessionId),
		);
		await this.deleteSessionMessages(sessionId);
		await this.deleteNotebookState(sessionId);
	}

	// ---- message history ---------------------------------------------------

	private sessionFilePath(sessionId: string): string {
		const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
		return join(this.sessionsDir, `${safeId}.json`);
	}

	async saveSessionMessages(
		sessionId: string,
		agentId: string,
		messages: ChatMessage[],
	): Promise<void> {
		await mkdir(this.sessionsDir, { recursive: true });
		const data: SessionMessagesFile = {
			version: 1,
			sessionId,
			agentId,
			messages: messages.map((m) => ({
				id: m.id,
				role: m.role,
				content: m.content,
				// Over the REST boundary timestamp arrives as an ISO string; in
				// process it is a Date. Normalize either to an ISO string.
				timestamp:
					m.timestamp instanceof Date
						? m.timestamp.toISOString()
						: String(m.timestamp),
			})),
			savedAt: new Date().toISOString(),
		};
		await writeFile(
			this.sessionFilePath(sessionId),
			JSON.stringify(data, null, 2),
		);
	}

	/** Load message history, or null when absent/invalid. */
	async loadSessionMessages(
		sessionId: string,
	): Promise<ChatMessage[] | null> {
		let text: string;
		try {
			text = await readFile(this.sessionFilePath(sessionId), "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw err;
		}
		try {
			const data = JSON.parse(text) as SessionMessagesFile;
			if (data.version !== 1 || !Array.isArray(data.messages))
				return null;
			return data.messages.map((m) => ({
				id: m.id,
				role: m.role,
				content: m.content,
				timestamp: new Date(m.timestamp),
			}));
		} catch {
			return null;
		}
	}

	async deleteSessionMessages(sessionId: string): Promise<void> {
		await rm(this.sessionFilePath(sessionId), { force: true });
	}

	// ---- notebook session sidecars ----------------------------------------

	/**
	 * The sidecar is `<id>.jsonl`, one record per line (trustant/trustant#340).
	 * `<id>.json` is the single-document sidecar written before that: still
	 * read, and removed by the next save.
	 */
	private notebookFilePath(sessionId: string, ext = "jsonl"): string {
		const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
		return join(this.notebooksDir, `${safeId}.${ext}`);
	}

	/** Run one sidecar operation after the session's previous ones. */
	private async notebookLocked(
		sessionId: string,
		operation: () => Promise<void>,
	): Promise<void> {
		const previous =
			this.notebookWriteLocks.get(sessionId) ?? Promise.resolve();
		const write = previous.catch(() => {}).then(operation);
		this.notebookWriteLocks.set(sessionId, write);
		try {
			await write;
		} finally {
			if (this.notebookWriteLocks.get(sessionId) === write) {
				this.notebookWriteLocks.delete(sessionId);
			}
		}
	}

	private static notebookLines(records: unknown): string {
		if (!Array.isArray(records) || records.length === 0) {
			throw new Error("Bad request: invalid notebook records");
		}
		return records
			.map((item) => `${JSON.stringify(normalizeNotebookRecord(item))}\n`)
			.join("");
	}

	private static parseNotebookLines(text: string): NotebookRecord[] {
		const lines = text.split("\n");
		// Every record ends with a newline. Text after the last one is an
		// append cut short by a crash: dropping it loses that change only.
		lines.pop();
		return lines
			.filter(Boolean)
			.map((line) => normalizeNotebookRecord(JSON.parse(line)));
	}

	/**
	 * APPEND changes to the committed sidecar (notebookStateDelta). Refused
	 * with a Conflict when the sidecar is not the one the caller last saved
	 * (another tab, a restart): the caller then saves in full.
	 */
	async appendNotebookDelta(
		sessionId: string,
		saveId: string,
		records: unknown,
	): Promise<void> {
		const lines = SessionStore.notebookLines(records);
		await this.notebookLocked(sessionId, async () => {
			const committed = this.notebookCommitted.get(sessionId);
			if (
				!committed ||
				committed.saveId !== saveId ||
				this.notebookSaves.has(sessionId)
			) {
				throw new Error(
					"Conflict: the notebook on disk is not the one last saved",
				);
			}
			for (const item of records as unknown[]) {
				const change = normalizeNotebookRecord(item);
				if (
					change.type === "node" ||
					(change.type === "output" &&
						!committed.nodes.has(change.node))
				) {
					throw new Error("Bad request: invalid notebook change");
				}
			}
			await appendFile(this.notebookFilePath(sessionId), lines);
		});
	}

	/**
	 * Start a save: WRITE its first chunk to the temporary file, replacing an
	 * unfinished save. WHY a temporary file: the save spans several requests,
	 * and a reader must never see half of it; a rejected or abandoned save
	 * leaves the previous sidecar in place.
	 */
	async writeNotebookChunk(
		sessionId: string,
		saveId: string,
		records: unknown,
		last: boolean,
	): Promise<void> {
		const lines = SessionStore.notebookLines(records);
		await this.notebookLocked(sessionId, async () => {
			await mkdir(this.notebooksDir, { recursive: true });
			await writeFile(
				this.notebookFilePath(sessionId, "jsonl.tmp"),
				lines,
			);
			this.notebookSaves.set(sessionId, saveId);
			if (last) await this.commitNotebookSave(sessionId, saveId);
		});
	}

	/** Continue a save: APPEND a chunk. Only the save in progress may. */
	async appendNotebookChunk(
		sessionId: string,
		saveId: string,
		records: unknown,
		last: boolean,
	): Promise<void> {
		const lines = SessionStore.notebookLines(records);
		await this.notebookLocked(sessionId, async () => {
			if (this.notebookSaves.get(sessionId) !== saveId) {
				throw new Error(
					"Conflict: this notebook save was replaced by a newer one",
				);
			}
			await appendFile(
				this.notebookFilePath(sessionId, "jsonl.tmp"),
				lines,
			);
			if (last) await this.commitNotebookSave(sessionId, saveId);
		});
	}

	/** Validate the assembled save, then put it in place atomically. */
	private async commitNotebookSave(
		sessionId: string,
		saveId: string,
	): Promise<void> {
		const tmp = this.notebookFilePath(sessionId, "jsonl.tmp");
		this.notebookSaves.delete(sessionId);
		this.notebookCommitted.delete(sessionId);
		let state: NotebookSessionState;
		try {
			state = notebookRecordsToState(
				SessionStore.parseNotebookLines(await readFile(tmp, "utf8")),
			);
		} catch (error) {
			await rm(tmp, { force: true });
			throw error;
		}
		await rename(tmp, this.notebookFilePath(sessionId));
		await rm(this.notebookFilePath(sessionId, "json"), { force: true });
		this.notebookCommitted.set(sessionId, {
			saveId,
			nodes: new Set(state.nodes.map((node) => node.id)),
		});
	}

	/** Save a whole state through the same write-then-append path. */
	async saveNotebookState(
		sessionId: string,
		state: NotebookSessionState,
	): Promise<void> {
		const chunks = chunkNotebookRecords(
			notebookStateToRecords(normalizeNotebookSessionState(state)),
		);
		const saveId = `server-${++this.notebookSaveSeq}`;
		for (let i = 0; i < chunks.length; i++) {
			const last = i === chunks.length - 1;
			if (i === 0) {
				await this.writeNotebookChunk(
					sessionId,
					saveId,
					chunks[i],
					last,
				);
			} else {
				await this.appendNotebookChunk(
					sessionId,
					saveId,
					chunks[i],
					last,
				);
			}
		}
	}

	async loadNotebookState(
		sessionId: string,
	): Promise<NotebookSessionState | null> {
		try {
			return notebookRecordsToState(
				SessionStore.parseNotebookLines(
					await readFile(this.notebookFilePath(sessionId), "utf8"),
				),
			);
		} catch (error) {
			if (error instanceof SyntaxError) return null;
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		try {
			const value = JSON.parse(
				await readFile(
					this.notebookFilePath(sessionId, "json"),
					"utf8",
				),
			);
			return normalizeNotebookSessionState(value);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			if (error instanceof SyntaxError) return null;
			throw error;
		}
	}

	async cloneNotebookState(
		sourceSessionId: string,
		targetSessionId: string,
	): Promise<void> {
		const state = await this.loadNotebookState(sourceSessionId);
		if (state) await this.saveNotebookState(targetSessionId, state);
	}

	async deleteNotebookState(sessionId: string): Promise<void> {
		this.notebookSaves.delete(sessionId);
		this.notebookCommitted.delete(sessionId);
		for (const ext of ["jsonl", "jsonl.tmp", "json"]) {
			await rm(this.notebookFilePath(sessionId, ext), { force: true });
		}
	}
}
