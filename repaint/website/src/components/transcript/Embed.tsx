import { safeTranscriptUrl } from "@repaint/transcripts";
import type { ReactElement } from "react";
import type { EmbedJSON } from "@repaint/discord-core";

import { Markdown } from "@/components/transcript/Markdown";
import { Media, resolveMedia } from "@/components/transcript/Media";
import { safeLink } from "@/components/transcript/Links";

/**
 * Displays captured embeds with separate Discord formatting rules for each text surface.
 * Author and footer text stay literal; titles and field names allow inline formatting.
 *
 * @param props - The serialized embed, captured mention names, and owning message's attachments.
 * @returns A rich embed or a standalone image/video preview, without active embedded websites.
 */
export function Embed({
	embed,
	mentions,
	attachments
}: {
	embed: EmbedJSON;
	mentions: Record<string, string>;
	attachments: readonly string[];
}): ReactElement {
	const image = resolveMedia(embed.image?.proxyUrl || embed.image?.url, attachments);
	const thumbnail = resolveMedia(embed.thumbnail?.proxyUrl || embed.thumbnail?.url, attachments);
	const video = resolveMedia(embed.video?.proxyUrl || embed.video?.url, attachments);
	const url = safeLink(embed.url);
	const authorUrl = safeLink(embed.author?.url);
	const authorIcon = safeTranscriptUrl(embed.author?.proxyIconUrl || embed.author?.iconUrl);
	const footerIcon = safeTranscriptUrl(embed.footer?.proxyIconUrl || embed.footer?.iconUrl);
	const timestamp = embed.createdAt ? new Date(embed.createdAt) : null;
	const validTimestamp = timestamp && Number.isFinite(timestamp.getTime());
	const fieldSpans = getFieldSpans(embed.fields ?? [], thumbnail ? 2 : 3);
	const playable =
		video &&
		(/\.(mp4|webm|mov)(?:\?|$)/i.test(video) ||
			embed.video?.contentType?.startsWith("video/"));

	if (embed.type === "image" || embed.type === "gifv" || embed.type === "video") {
		return (
			<Media
				url={playable ? video : image || thumbnail || url}
				kind={playable ? "video" : "image"}
			/>
		);
	}

	return (
		<article
			className={`message-embed${thumbnail ? " has-thumbnail" : ""}`}
			style={{
				borderLeftColor:
					embed.hexColor && /^#[0-9a-f]{6}$/i.test(embed.hexColor)
						? embed.hexColor
						: "var(--line)"
			}}
		>
			<div className="embed-body">
				{embed.provider?.name && (
					<div className="embed-provider">{embed.provider.name}</div>
				)}
				{embed.author?.name && (
					<div className="embed-author">
						{authorIcon && (
							<img
								src={authorIcon}
								alt=""
								loading="lazy"
								referrerPolicy="no-referrer"
							/>
						)}
						{authorUrl ? (
							<a href={authorUrl} target="_blank" rel="noopener noreferrer">
								{embed.author.name}
							</a>
						) : (
							embed.author.name
						)}
					</div>
				)}
				{embed.title && (
					<div className="embed-title">
						{url ? (
							<a href={url} target="_blank" rel="noopener noreferrer">
								<Markdown
									text={embed.title}
									mentions={mentions}
									context="inline"
								/>
							</a>
						) : (
							<Markdown
								text={embed.title}
								mentions={mentions}
								context="inline"
							/>
						)}
					</div>
				)}
				{embed.description && (
					<div className="embed-description">
						<Markdown
							text={embed.description}
							mentions={mentions}
							context="embedDescription"
						/>
					</div>
				)}
			</div>
			{thumbnail && (
				<div className="embed-thumbnail">
					<Media url={thumbnail} kind="image" />
				</div>
			)}
			{embed.fields?.length > 0 && (
				<div className="embed-fields">
					{embed.fields.map((field, index) => (
						<div
							className={`embed-field${field.inline ? " inline" : ""}`}
							style={{ gridColumn: `span ${fieldSpans[index]}` }}
							key={index}
						>
							<div className="embed-field-name">
								<Markdown
									text={field.name}
									mentions={mentions}
									context="inline"
								/>
							</div>
							<Markdown
								text={field.value}
								mentions={mentions}
								context="embedField"
							/>
						</div>
					))}
				</div>
			)}
			{(image || playable) && (
				<div className="embed-media">
					<Media
						url={playable ? video : image}
						kind={playable ? "video" : "image"}
					/>
				</div>
			)}
			{(embed.footer?.text || validTimestamp) && (
				<div className="embed-footer">
					{footerIcon && (
						<img
							src={footerIcon}
							alt=""
							loading="lazy"
							referrerPolicy="no-referrer"
						/>
					)}
					<span>
						{embed.footer?.text}
						{embed.footer?.text && validTimestamp ? " • " : null}
						{validTimestamp && (
							<time dateTime={timestamp.toISOString()}>
								{timestamp.toLocaleString(undefined, {
									dateStyle: "short",
									timeStyle: "short"
								})}
							</time>
						)}
					</span>
				</div>
			)}
		</article>
	);
}

/**
 * Fits consecutive inline fields into equal-width rows, including incomplete rows.
 * A thumbnail leaves room for two columns; other embeds allow up to three.
 */
function getFieldSpans(fields: EmbedJSON["fields"], columns: number): number[] {
	const spans = fields.map(() => 6);
	let start = 0;

	while (start < fields.length) {
		if (!fields[start]?.inline) {
			start++;
			continue;
		}

		let end = start;
		while (end < fields.length && fields[end]?.inline && end - start < columns) end++;
		for (let index = start; index < end; index++) spans[index] = 6 / (end - start);
		start = end;
	}

	return spans;
}
