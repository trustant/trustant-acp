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
 * Asks the Trustant app page, which frames the chat and has the user's session,
 * for the Figma plugin and its connection code (trustant/trustant#343).
 */
const REQUEST = "trustant-figma";
const CODE_MESSAGE = "trustant-figma-code";
const TIMEOUT_MS = 15_000;

/** Outside Trustant there is nobody to ask; only the file path works there. */
export function figmaHostAvailable(win: Window = window): boolean {
	return win.parent !== win;
}

export function downloadFigmaPlugin(win: Window = window): void {
	win.parent.postMessage({ type: REQUEST, action: "plugin" }, "*");
}

export function requestFigmaCode(win: Window = window): Promise<string> {
	return new Promise((resolve, reject) => {
		const finish = (): void => {
			win.removeEventListener("message", onMessage);
			clearTimeout(timer);
		};
		const onMessage = (event: MessageEvent): void => {
			if (event.source !== win.parent) return;
			const data = event.data as {
				type?: unknown;
				code?: unknown;
				error?: unknown;
			} | null;
			if (data?.type !== CODE_MESSAGE) return;
			finish();
			if (typeof data.code === "string") resolve(data.code);
			else reject(new Error(String(data.error ?? "No code was received.")));
		};
		const timer = setTimeout(() => {
			finish();
			reject(new Error("Trustant did not answer. Try again."));
		}, TIMEOUT_MS);
		win.addEventListener("message", onMessage);
		win.parent.postMessage({ type: REQUEST, action: "code" }, "*");
	});
}
