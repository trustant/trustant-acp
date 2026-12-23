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
 * Chooses what a Build message carries: images, a Figma link, or designs
 * made in Design mode (trustant/trustant#343).
 */
import React, { useEffect, useRef, useState } from "react";
import type { DesignSummary } from "../server/designs";
import type { FigmaFrame } from "../server/figma";
import {
	IMAGE_TYPES,
	designAttachment,
	type Attachment,
} from "./attachments";
import type { AcpTransport } from "./transport";

interface AttachmentPickerProps {
	transport: AcpTransport;
	vision: boolean;
	figma: boolean;
	onFiles: (files: File[]) => void;
	onAttach: (attachment: Omit<Attachment, "id">) => void;
	onClose: () => void;
}

export function AttachmentPicker({
	transport,
	vision,
	figma,
	onFiles,
	onAttach,
	onClose,
}: AttachmentPickerProps): React.ReactElement {
	const [link, setLink] = useState("");
	const [frames, setFrames] = useState<FigmaFrame[] | null>(null);
	const [designs, setDesigns] = useState<DesignSummary[] | null>(null);
	const [chosen, setChosen] = useState<Record<string, string[]>>({});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const openRef = useRef(true);

	useEffect(() => {
		openRef.current = true;
		transport
			.listDesigns()
			.then((found) => openRef.current && setDesigns(found))
			.catch(() => openRef.current && setDesigns([]));
		return () => {
			openRef.current = false;
		};
	}, [transport]);

	/** Run one import; a picker closed in the meantime attaches nothing. */
	const run = async (task: () => Promise<Omit<Attachment, "id"> | null>) => {
		setBusy(true);
		setError(null);
		try {
			const attachment = await task();
			if (!openRef.current || !attachment) return;
			onAttach(attachment);
			onClose();
		} catch (e) {
			if (openRef.current) {
				setError(
					String((e as Error).message ?? e).replace(
						/^(?:Bad request|Forbidden|Upstream): /,
						"",
					),
				);
			}
		} finally {
			if (openRef.current) setBusy(false);
		}
	};

	const importLink = (nodeId?: string) =>
		run(async () => {
			const found = await transport.importFigma(link, nodeId);
			if ("frames" in found) {
				if (found.frames.length === 0) {
					throw new Error("The Figma page has no frames.");
				}
				setFrames(found.frames);
				return null;
			}
			return {
				kind: "figma",
				name: found.name,
				design: { source: found.source, text: found.outline },
				images: found.png
					? [{ name: found.name, mimeType: "image/png", data: found.png }]
					: [],
			};
		});

	const attachDesign = (design: DesignSummary) =>
		run(() =>
			designAttachment(transport, {
				page: design.id,
				designs: chosen[design.id] ?? [],
			}),
		);

	return (
		<div className="modal-backdrop" onClick={onClose}>
			<div
				className="modal attachment-picker"
				role="dialog"
				aria-modal="true"
				aria-label="Attach to the message"
				onClick={(e) => e.stopPropagation()}
				onKeyDown={(e) => e.key === "Escape" && onClose()}
			>
				<div className="modal-title">Attach to the message</div>
				{error && (
					<div className="session-error" role="alert">
						{error}
					</div>
				)}
				<section>
					<h3>Images</h3>
					{vision ? (
						<input
							type="file"
							aria-label="Images"
							accept={IMAGE_TYPES.join(",")}
							multiple
							disabled={busy}
							onChange={(e) => {
								onFiles([...(e.target.files ?? [])]);
								onClose();
							}}
						/>
					) : (
						<p className="modal-desc">
							The selected model does not accept images. Choose another
							model, or tick Images for it in Configure if it does.
							Designs are attached as text only.
						</p>
					)}
				</section>
				<section>
					<h3>Figma link</h3>
					{figma ? (
						<form
							className="attachment-link"
							onSubmit={(e) => {
								e.preventDefault();
								void importLink();
							}}
						>
							<input
								type="url"
								autoFocus
								aria-label="Figma link"
								placeholder="https://www.figma.com/design/…"
								value={link}
								disabled={busy}
								onChange={(e) => {
									setLink(e.target.value);
									setFrames(null);
								}}
							/>
							<button type="submit" disabled={busy || !link.trim()}>
								{busy ? "Reading…" : "Attach"}
							</button>
						</form>
					) : (
						<p className="modal-desc">
							Add a Figma token in Trustant's Configure page to attach
							links.
						</p>
					)}
					{frames && (
						<>
							<p className="modal-desc">Choose a frame:</p>
							<div className="session-list">
								{frames.map((frame) => (
									<button
										key={frame.id}
										className="session-resume"
										disabled={busy}
										onClick={() => void importLink(frame.id)}
									>
										<span>{frame.name}</span>
										<small>{frame.page}</small>
									</button>
								))}
							</div>
						</>
					)}
				</section>
				<section>
					<h3>Designs</h3>
					{designs?.length ? (
						designs.map((page) => {
							const picked = chosen[page.id] ?? [];
							const pick = (ids: string[]) =>
								setChosen((prev) => ({ ...prev, [page.id]: ids }));
							return (
								<fieldset key={page.id} className="design-page" disabled={busy}>
									<legend>
										<label>
											<input
												type="checkbox"
												checked={picked.length === page.screens.length}
												onChange={(e) =>
													pick(
														e.target.checked
															? page.screens.map((s) => s.id)
															: [],
													)
												}
											/>{" "}
											{page.name}
										</label>
									</legend>
									{page.screens.map((screen) => (
										<label key={screen.id}>
											<input
												type="checkbox"
												checked={picked.includes(screen.id)}
												onChange={(e) =>
													pick(
														e.target.checked
															? [...picked, screen.id]
															: picked.filter((id) => id !== screen.id),
													)
												}
											/>{" "}
											{screen.name}
										</label>
									))}
									<button
										type="button"
										disabled={busy || picked.length === 0}
										onClick={() => void attachDesign(page)}
									>
										Attach
									</button>
								</fieldset>
							);
						})
					) : (
						<p className="modal-desc">
							{designs ? "No designs yet. Select Design to make some." : "Loading…"}
						</p>
					)}
				</section>
				<div className="modal-actions">
					<button className="secondary" onClick={onClose}>
						Close
					</button>
				</div>
			</div>
		</div>
	);
}
