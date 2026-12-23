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

/** Shown after Design mode saved a prototype: how to draw it in Figma. */
import React, { useState } from "react";
import type { DesignSummary } from "../server/designs";
import {
	downloadFigmaPlugin,
	figmaHostAvailable,
	requestFigmaCode,
} from "./figma-bridge";
import type { AcpTransport } from "./transport";

export function DesignCard({
	design,
	transport,
	onAddToContext,
	onClose,
}: {
	design: DesignSummary;
	transport: AcpTransport;
	onAddToContext: () => Promise<void>;
	onClose: () => void;
}): React.ReactElement {
	const [code, setCode] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const framed = figmaHostAvailable();

	const addToContext = async () => {
		setError(null);
		try {
			await onAddToContext();
		} catch (e) {
			setError(String((e as Error).message ?? e));
		}
	};

	const askCode = async () => {
		setError(null);
		try {
			setCode(await requestFigmaCode());
		} catch (e) {
			setError(String((e as Error).message ?? e));
		}
	};

	const saveFile = async () => {
		setError(null);
		try {
			const { json } = await transport.readDesign(design.id);
			const url = URL.createObjectURL(
				new Blob([json], { type: "application/json" }),
			);
			const link = document.createElement("a");
			link.href = url;
			link.download = `${design.id}.design.json`;
			link.click();
			window.setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch (e) {
			setError(String((e as Error).message ?? e));
		}
	};

	return (
		<section className="design-card" aria-label={`Prototype ${design.name}`}>
			<div className="design-card-head">
				<strong>{design.name}</strong>
				<span role="status">
					{design.drawn
						? "Drawn in Figma"
						: `${design.screens.length} ${design.screens.length === 1 ? "screen" : "screens"}, not drawn in Figma yet`}
				</span>
				<button type="button" aria-label="Close" onClick={onClose}>
					×
				</button>
			</div>
			<div className="design-card-actions">
				<button type="button" onClick={() => void addToContext()}>
					Add to context
				</button>
				{design.url && (
					<a href={design.url} target="_blank" rel="noreferrer">
						Open in Figma
					</a>
				)}
			</div>
			{design.drawn ? (
				!design.url && (
					<p>
						For a link here, paste the link of the Figma file in the Trustant
						plugin.
					</p>
				)
			) : (
				<>
					<p>
						If the Trustant plugin is open and connected in Figma, it draws this
						by itself in a few seconds. Otherwise:
					</p>
					<ol>
						<li>
							<a
								href="https://www.figma.com/design/new"
								target="_blank"
								rel="noreferrer"
							>
								Open a new Figma file
							</a>{" "}
							in the Figma desktop app.
						</li>
						<li>
							{framed ? (
								<button type="button" onClick={() => downloadFigmaPlugin()}>
									Get the plugin
								</button>
							) : (
								"Get the plugin from Trustant"
							)}{" "}
							the first time: unzip it, then in Figma choose Plugins,
							Development, Import plugin from manifest.
						</li>
						<li>
							Run the Trustant plugin
							{framed && (
								<>
									{" and type "}
									{code ? (
										<code>{code}</code>
									) : (
										<button type="button" onClick={() => void askCode()}>
											a connection code
										</button>
									)}
								</>
							)}
							.
						</li>
					</ol>
					<p>
						If the plugin cannot reach Trustant, open{" "}
						<button type="button" onClick={() => void saveFile()}>
							this file
						</button>{" "}
						in it instead.
					</p>
				</>
			)}
			{error && (
				<div className="session-error" role="alert">
					{error}
				</div>
			)}
		</section>
	);
}
