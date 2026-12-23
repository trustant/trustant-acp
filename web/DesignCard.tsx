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

/** Shown after Design mode saved designs: see them, or build them. */
import React, { useState } from "react";
import type { DesignSummary } from "../server/designs";

export function DesignCard({
	design,
	onAddToContext,
	onClose,
}: {
	design: DesignSummary;
	onAddToContext: () => Promise<void>;
	onClose: () => void;
}): React.ReactElement {
	const [error, setError] = useState<string | null>(null);
	const count = design.screens.length;
	return (
		<section className="design-card" aria-label={`Designs of ${design.name}`}>
			<div className="design-card-head">
				<strong>{design.name}</strong>
				<span>{count === 1 ? "1 design" : `${count} designs`}</span>
				<button type="button" aria-label="Close" onClick={onClose}>
					×
				</button>
			</div>
			<div className="design-card-actions">
				{/* The tab belongs to the Trustant page around this one. */}
				{window.parent !== window && (
					<button
						type="button"
						onClick={() =>
							window.parent.postMessage(
								{ type: "trustant-open-designs", page: design.id },
								"*",
							)
						}
					>
						View designs
					</button>
				)}
				<button
					type="button"
					onClick={() =>
						onAddToContext().catch((e: unknown) =>
							setError(String((e as Error).message ?? e)),
						)
					}
				>
					Add to context
				</button>
			</div>
			{error && (
				<div className="session-error" role="alert">
					{error}
				</div>
			)}
		</section>
	);
}
