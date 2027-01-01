import { type ReactElement, useState } from "react";

/**
 * Displays captured custom emoji or pinned Twemoji artwork, retaining text if the CDN fails.
 *
 * @param props - The original emoji name and optional custom emoji identity.
 * @returns A non-draggable inline image, or the original text when unavailable.
 */
export function Emoji({
	name,
	id,
	animated = false
}: {
	name: string;
	id?: string | null;
	animated?: boolean;
}): ReactElement {
	const [failedUrl, setFailedUrl] = useState<string | null>(null);
	const custom = id && /^\d{17,20}$/.test(id);
	const value = name.includes("\u200d") ? name : name.replace(/\ufe0f/g, "");
	const code = Array.from(value, character => character.codePointAt(0)!.toString(16)).join("-");
	const url = custom
		? `https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "png"}?size=48`
		: `https://cdn.jsdelivr.net/gh/jdecked/twemoji@16.0.1/assets/svg/${code}.svg`;
	const label = custom ? `:${name}:` : name;

	return failedUrl === url ? (
		<span>{label}</span>
	) : (
		<img
			className="emoji"
			src={url}
			alt={label}
			draggable={false}
			loading="lazy"
			referrerPolicy="no-referrer"
			onError={() => setFailedUrl(url)}
		/>
	);
}
