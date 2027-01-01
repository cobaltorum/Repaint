import type { CSSProperties, ReactElement, ReactNode } from "react";

/**
 * A full-page message for loading, errors, and missing transcripts, laid out like the dashboard's.
 *
 * @param props - What to show.
 * @param props.title - The heading.
 * @param props.body - The explanation under it.
 * @param props.role - `alert` for errors, `status` while loading, so screen readers announce it.
 * @param props.icon - Shown in place of the logo, such as the loader.
 * @returns The message, centred on the page.
 */
export function Notice({
	title,
	body,
	role,
	icon
}: {
	title: string;
	body: string;
	role?: "alert" | "status";
	icon?: ReactNode;
}): ReactElement {
	return (
		<main className="notice" role={role}>
			{icon ?? <img className="notice-logo" src="/branding/drawn.svg" alt="" />}
			<h1>{title}</h1>
			<p>{body}</p>
		</main>
	);
}

/**
 * Repaint's loader, as on the dashboard: a paintbrush tilted like a backslash, with a drop that
 * swells at its tip, falls, and splashes.
 *
 * @returns The decorative loader; the surrounding notice carries the status text.
 */
export function PaintLoader(): ReactElement {
	return (
		<svg viewBox="-4 0 40 56" aria-hidden="true" className="paint-loader">
			<g transform="rotate(140 16 18)">
				<rect x="14" y="0" width="4" height="14" rx="2" fill="#5865f2" />
				<rect x="12.5" y="13" width="7" height="6" rx="1" fill="#c9cde0" />
				<rect x="12.5" y="16" width="7" height="1" fill="#686e94" />
				<path d="M12.5 19h7v2.5c0 2.5-1.8 4.3-3.5 5.5-1.7-1.2-3.5-3-3.5-5.5Z" />
			</g>
			<g transform="translate(-8 -15.5)">
				<path
					className="drop"
					d="M20 34c2 2.6 3 4.2 3 5.6a3 3 0 0 1-6 0c0-1.4 1-3 3-5.6Z"
				/>
				<ellipse className="splash" cx="20" cy="58.6" rx="7" ry="1.8" />
				<circle
					className="spray"
					cx="20"
					cy="57.6"
					r="1.3"
					style={{ "--spray": "-9px" } as CSSProperties}
				/>
				<circle
					className="spray"
					cx="20"
					cy="57.6"
					r="1.3"
					style={{ "--spray": "8px" } as CSSProperties}
				/>
			</g>
		</svg>
	);
}
