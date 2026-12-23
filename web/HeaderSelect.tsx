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
 * Header dropdown (agent, model, thinking/reasoning): a button plus a listbox.
 *
 * WHY not a native <select>: its open list is drawn by the browser or the OS
 * (a system menu on macOS), so it cannot wear the chat's light/dark palette
 * (trustant/trustant#334). Keyboard and closing behaviour follow the native one.
 */
import React, {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";

/** Marks the header items that shrink to their CSS min-width (min-width-bridge.ts). */
export const HEADER_SELECT_CLASS = "header-select";

export interface HeaderSelectOption {
	value: string;
	label: string;
}

/** Keys typed within this time of each other extend the same search. */
const TYPE_AHEAD_MS = 600;
/** Space kept between the menu and the edges of the viewport, in px. */
const MENU_MARGIN = 8;
const MENU_GAP = 4;

/** Row reached by a navigation key, or null when the key does not navigate. */
export function nextIndex(
	key: string,
	current: number,
	count: number,
): number | null {
	if (count === 0) return null;
	switch (key) {
		case "ArrowDown":
			return Math.min(current + 1, count - 1);
		case "ArrowUp":
			return Math.max(current - 1, 0);
		case "Home":
			return 0;
		case "End":
			return count - 1;
		default:
			return null;
	}
}

/**
 * Row matching the typed text, or -1. One letter (also when repeated) moves to
 * the next row starting with it; a longer text may stay on the current row.
 */
export function typeAheadIndex(
	labels: string[],
	typed: string,
	current: number,
): number {
	const text = typed.toLowerCase();
	if (!text) return -1;
	const repeated = [...text].every((char) => char === text[0]);
	const search = repeated ? text[0] : text;
	const start = Math.max(current, 0) + (repeated ? 1 : 0);
	for (let i = 0; i < labels.length; i++) {
		const index = (start + i) % labels.length;
		if (labels[index].toLowerCase().startsWith(search)) return index;
	}
	return -1;
}

/**
 * Place the menu under its button, inside the viewport. With more room above
 * (the composer, at the bottom of the page) it opens upwards.
 */
export function placeMenu(
	button: { left: number; top: number; bottom: number },
	menu: { width: number; height: number },
	viewport: { width: number; height: number },
): { left: number; top: number; maxHeight: number } {
	const rightmost = viewport.width - menu.width - MENU_MARGIN;
	const left = Math.max(MENU_MARGIN, Math.min(button.left, rightmost));
	const below = button.bottom + MENU_GAP;
	const roomBelow = Math.max(0, viewport.height - below - MENU_MARGIN);
	const roomAbove = Math.max(0, button.top - MENU_GAP - MENU_MARGIN);
	if (menu.height > roomBelow && roomAbove > roomBelow) {
		const height = Math.min(menu.height, roomAbove);
		return {
			left,
			top: button.top - MENU_GAP - height,
			maxHeight: roomAbove,
		};
	}
	return { left, top: below, maxHeight: roomBelow };
}

interface HeaderSelectProps {
	value: string;
	options: HeaderSelectOption[];
	onChange: (value: string) => void;
	/** Accessible name. */
	label: string;
	/** Tooltip; defaults to the label. */
	title?: string;
	/** Shown when no option has the current value. */
	placeholder?: string;
	className?: string;
	disabled?: boolean;
}

export function HeaderSelect({
	value,
	options,
	onChange,
	label,
	title = label,
	placeholder = "",
	className = "",
	disabled = false,
}: HeaderSelectProps): React.ReactElement {
	const id = useId();
	const [open, setOpen] = useState(false);
	const [active, setActive] = useState(-1);
	const rootRef = useRef<HTMLDivElement>(null);
	const buttonRef = useRef<HTMLButtonElement>(null);
	const listRef = useRef<HTMLUListElement>(null);
	const typedRef = useRef({ text: "", at: 0 });

	const selected = options.findIndex((o) => o.value === value);
	const close = useCallback(() => setOpen(false), []);

	const show = () => {
		typedRef.current = { text: "", at: 0 };
		setActive(Math.max(selected, 0));
		setOpen(true);
		// Safari does not focus a clicked button, and the keys are heard on it.
		buttonRef.current?.focus();
	};

	const choose = (index: number) => {
		close();
		const option = options[index];
		if (option && option.value !== value) onChange(option.value);
	};

	// A turn that starts disables the picker: its menu must not stay usable.
	useEffect(() => {
		if (disabled) close();
	}, [disabled, close]);

	useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			if (!rootRef.current?.contains(event.target as Node)) close();
		};
		document.addEventListener("pointerdown", onPointerDown);
		// Framed by Trustant, a click in the workbench only blurs this window.
		window.addEventListener("blur", close);
		window.addEventListener("resize", close);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			window.removeEventListener("blur", close);
			window.removeEventListener("resize", close);
		};
	}, [open, close]);

	useLayoutEffect(() => {
		const button = buttonRef.current;
		const list = listRef.current;
		if (!open || !button || !list) return;
		const rect = button.getBoundingClientRect();
		list.style.minWidth = `${rect.width}px`;
		// Measured at its full height, not at the one set the last time.
		list.style.maxHeight = "";
		const place = placeMenu(
			rect,
			{ width: list.offsetWidth, height: list.offsetHeight },
			{ width: window.innerWidth, height: window.innerHeight },
		);
		list.style.left = `${place.left}px`;
		list.style.top = `${place.top}px`;
		list.style.maxHeight = `${place.maxHeight}px`;
	}, [open, options]);

	useLayoutEffect(() => {
		if (!open) return;
		listRef.current?.children[active]?.scrollIntoView({ block: "nearest" });
	}, [open, active]);

	const onKeyDown = (event: React.KeyboardEvent) => {
		if (event.ctrlKey || event.metaKey || event.altKey) return;
		const { key } = event;
		if (!open) {
			if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(key)) {
				event.preventDefault();
				show();
			}
			return;
		}
		if (key === "Tab") {
			close();
			return;
		}
		if (key === "Escape") {
			event.preventDefault();
			close();
			return;
		}
		const typed = typedRef.current;
		const typing =
			typed.text !== "" && event.timeStamp - typed.at < TYPE_AHEAD_MS;
		// A space inside a search ("GPT 5") belongs to the text.
		if (key === "Enter" || (key === " " && !typing)) {
			event.preventDefault();
			choose(active);
			return;
		}
		const next = nextIndex(key, active, options.length);
		if (next !== null) {
			event.preventDefault();
			setActive(next);
			return;
		}
		if (key.length !== 1) return;
		event.preventDefault();
		const text = (typing ? typed.text : "") + key;
		typedRef.current = { text, at: event.timeStamp };
		const match = typeAheadIndex(
			options.map((o) => o.label),
			text,
			active,
		);
		if (match >= 0) setActive(match);
	};

	return (
		<div
			ref={rootRef}
			className={`${HEADER_SELECT_CLASS} ${className}`.trim()}
		>
			<button
				ref={buttonRef}
				type="button"
				role="combobox"
				className="header-select-button"
				aria-label={label}
				aria-haspopup="listbox"
				aria-expanded={open}
				aria-controls={open ? `${id}-list` : undefined}
				aria-activedescendant={
					open && active >= 0 ? `${id}-${active}` : undefined
				}
				title={title}
				disabled={disabled}
				onClick={() => (open ? close() : show())}
				onKeyDown={onKeyDown}
			>
				<span className="header-select-value">
					{options[selected]?.label ?? placeholder}
				</span>
				<svg
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="m6 9 6 6 6-6" />
				</svg>
			</button>
			{open && (
				<ul
					ref={listRef}
					id={`${id}-list`}
					className="header-select-menu"
					role="listbox"
					aria-label={label}
					// Keep the focus, hence the keys, on the button.
					onMouseDown={(event) => event.preventDefault()}
				>
					{options.map((option, index) => (
						<li
							key={option.value}
							id={`${id}-${index}`}
							role="option"
							aria-selected={index === selected}
							className={index === active ? "is-active" : undefined}
							onMouseMove={() => setActive(index)}
							onClick={() => choose(index)}
						>
							<span className="header-select-check" aria-hidden="true">
								{index === selected ? "✓" : ""}
							</span>
							{option.label}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
