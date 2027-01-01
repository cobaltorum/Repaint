import { safeTranscriptUrl } from "@repaint/transcripts";
import { type ReactElement, useState } from "react";
import { DiscordSpoiler } from "@skyra/discord-components-react";

/**
 * Displays media from a captured URL without fetching it through the viewer's server.
 *
 * @param props - The source and presentation options for one media item.
 * @param props.url - The captured HTTPS URL, or null when the source is unavailable.
 * @param props.name - The filename or accessible description; defaults to the URL's filename.
 * @param props.file - Whether to show a file link instead of a media preview; defaults to false.
 * @returns A media preview, file link, or an unavailable state for unsafe or failed sources.
 */
export function Media({
	url,
	name,
	file = false,
	kind
}: {
	url: string | null;
	name?: string | null;
	file?: boolean;
	kind?: "image" | "video" | "audio";
}): ReactElement {
	const [failedUrl, setFailedUrl] = useState<string | null>(null);
	const safe = safeTranscriptUrl(url);
	if (!safe) return <span className="unavailable">Media unavailable</span>;

	const label = name || filename(safe);
	const path = new URL(safe).pathname;
	if (failedUrl === safe)
		return (
			<a href={safe} target="_blank" rel="noopener noreferrer" className="file">
				{label} · Preview unavailable
			</a>
		);
	if (!file && (kind === "video" || (!kind && /\.(mp4|webm|mov)$/i.test(path))))
		return (
			<video
				className="media"
				src={safe}
				controls
				preload="none"
				onError={() => setFailedUrl(safe)}
				aria-label={label}
			/>
		);
	if (!file && (kind === "audio" || (!kind && /\.(mp3|ogg|wav|m4a)$/i.test(path))))
		return (
			<audio
				src={safe}
				controls
				preload="none"
				onError={() => setFailedUrl(safe)}
				aria-label={label}
			/>
		);
	if (file)
		return (
			<a className="file" href={safe} target="_blank" rel="noopener noreferrer">
				{label}
			</a>
		);
	return (
		<a href={safe} target="_blank" rel="noopener noreferrer">
			<img
				className="media"
				src={safe}
				alt={label}
				loading="lazy"
				referrerPolicy="no-referrer"
				onError={() => setFailedUrl(safe)}
			/>
		</a>
	);
}

/**
 * Preserves Discord's filename-based attachment spoilers without copying the underlying file.
 *
 * @param props - The captured attachment and where to load it from.
 * @param props.url - The captured Discord URL, which names the file and its type.
 * @param props.source - Where to load the file, such as Repaint's saved copy; defaults to the URL.
 * @param props.note - Explains why the saved copy is missing, shown under the attachment.
 * @returns Media or a file card, concealed when its filename starts with SPOILER_.
 */
export function Attachment({
	url,
	source = url,
	note
}: {
	url: string;
	source?: string | null;
	note?: string;
}): ReactElement {
	const name = filename(url);
	const path = safeTranscriptUrl(url) ? new URL(url).pathname : "";
	const extension = /\.(png|jpe?g|webp|gif|avif|mp4|webm|mov|mp3|ogg|wav|m4a)$/i.exec(path)?.[1];
	const kind = !extension
		? undefined
		: /^(mp4|webm|mov)$/i.test(extension)
			? "video"
			: /^(mp3|ogg|wav|m4a)$/i.test(extension)
				? "audio"
				: "image";
	const preview = <Media url={source} name={name} file={!extension} kind={kind} />;
	const media = note ? (
		<span className="attachment-note">
			{preview}
			<small>{note}</small>
		</span>
	) : (
		preview
	);
	return name.startsWith("SPOILER_") ? <DiscordSpoiler>{media}</DiscordSpoiler> : media;
}

/**
 * Resolves a media reference against only this message's captured attachments.
 *
 * @param url - An HTTPS source or attachment:// filename reference; may be absent.
 * @param attachments - Captured attachment URLs belonging to the current message.
 * @returns The matching attachment or safe HTTPS URL, or null when it cannot be resolved.
 */
export function resolveMedia(
	url: string | null | undefined,
	attachments: readonly string[]
): string | null {
	if (!url?.startsWith("attachment://")) return safeTranscriptUrl(url);
	const name = url.slice("attachment://".length);
	return attachments.find(attachment => filename(attachment) === name) ?? null;
}

/**
 * Extracts a display filename without trusting malformed URI escapes.
 *
 * @param url - The media URL whose final path segment should be decoded.
 * @returns The decoded filename, or "Attachment" when the path is empty or invalid.
 */
export function filename(url: string): string {
	try {
		return decodeURIComponent(new URL(url).pathname.split("/").pop() || "Attachment");
	} catch {
		return "Attachment";
	}
}
