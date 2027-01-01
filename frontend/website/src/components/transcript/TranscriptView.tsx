import { DiscordMessage, DiscordMessages, DiscordReply } from "@skyra/discord-components-react";
import {
	type TranscriptAttachmentMedia,
	type TranscriptDocument,
	type TranscriptMessage,
	safeTranscriptUrl
} from "@repaint/transcripts";
import { Fragment, type ReactElement, useEffect, useMemo, useRef, useState } from "react";

import { Components, isComponentsV2 } from "@/components/transcript/Components";
import { Embed } from "@/components/transcript/Embed";
import { applyDiscordTheme } from "@/components/transcript/DiscordTheme";
import { Markdown } from "@/components/transcript/Markdown";
import { Attachment, Media } from "@/components/transcript/Media";
import type { SavedMediaLink } from "@/server/Transcripts";

const PAGE_SIZE = 100;

/**
 * A run of consecutive messages from one channel on the current page.
 */
interface ChannelSection {
	/** The channel the messages were sent in, or null in older transcripts. */
	channelId: string | null;
	/** The messages, oldest first. */
	messages: TranscriptMessage[];
}

/**
 * A channel listed in the transcript's channel index.
 */
interface ChannelSummary {
	/** The channel's Discord ID. */
	id: string;
	/** The channel name resolved when the transcript was created. */
	name: string;
	/** The first message from this channel, which the index jumps to. */
	firstMessageId: string;
	/** How many captured messages, excluding reply context, came from this channel. */
	capturedCount: number;
}

/**
 * Displays a read-only Discord conversation, with only one page mounted at a time.
 *
 * @param props - The decrypted transcript to display.
 * @param props.document - The authenticated snapshot, including messages and captured appearance.
 * @returns The conversation, transcript metadata, and pagination controls when needed.
 */
export default function TranscriptView({
	document: transcript,
	mediaUrls
}: {
	document: TranscriptDocument;
	mediaUrls: Record<string, SavedMediaLink> | null;
}): ReactElement {
	const [page, setPage] = useState(0);
	const jumpTarget = useRef<string | null>(null);
	const messages = useMemo(
		() =>
			new Map(
				transcript.messages.map((message, index) => [message.id, { message, index }])
			),
		[transcript]
	);
	const capturedCount = transcript.messages.filter(message => !message.context).length;
	const pageCount = Math.max(1, Math.ceil(transcript.messages.length / PAGE_SIZE));
	const visible = transcript.messages.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
	const channels = useMemo(() => summarizeChannels(transcript), [transcript]);
	const isSectioned = channels.length > 1;
	const sections = isSectioned
		? splitSections(visible)
		: [{ channelId: null, messages: visible } satisfies ChannelSection];
	const channelSummaries = new Map(channels.map(channel => [channel.id, channel]));

	useEffect(() => {
		if (!jumpTarget.current) return;

		focusMessage(jumpTarget.current);
		jumpTarget.current = null;
	}, [page]);

	/**
	 * Opens the reply's page before moving focus to its committed message element.
	 *
	 * @param id - The captured message ID to reveal; unknown IDs leave the current page unchanged.
	 */
	function jumpTo(id: string): void {
		const target = messages.get(id);
		if (!target) return;

		const destination = Math.floor(target.index / PAGE_SIZE);
		if (destination === page) {
			focusMessage(id);
			return;
		}

		jumpTarget.current = id;
		setPage(destination);
	}

	/**
	 * Navigates pagination controls to the first message on their destination page.
	 *
	 * @param destination - The zero-based page index; pages without a first message are ignored.
	 */
	function changePage(destination: number): void {
		const first = transcript.messages[destination * PAGE_SIZE];
		if (first) jumpTo(first.id);
	}

	return (
		<main className="transcript">
			<header className="transcript-header">
				<div className="channel-heading">
					<div className="channel-title">
						<ChannelIcon size={20} />
						<h1>{transcript.channelName}</h1>
						<span className="guild-name">{transcript.guildName}</span>
					</div>
					<p className="capture-summary">
						{transcript.title} · {capturedCount} captured{" "}
						{capturedCount === 1 ? "message" : "messages"}
					</p>
					{transcript.guildId || transcript.channelId ? (
						<dl className="capture-identifiers" aria-label="Discord identifiers">
							{transcript.guildId ? (
								<div>
									<dt>Server ID</dt>
									<dd>
										<code>{transcript.guildId}</code>
									</dd>
								</div>
							) : null}
							{transcript.channelId ? (
								<div>
									<dt>Channel ID</dt>
									<dd>
										<code>{transcript.channelId}</code>
									</dd>
								</div>
							) : null}
						</dl>
					) : null}
				</div>
				<dl className="capture-dates" aria-label="Capture dates">
					<div>
						<dt>Created</dt>
						<dd>
							<time dateTime={transcript.createdAt}>
								{new Date(transcript.createdAt).toLocaleString(undefined, {
									dateStyle: "medium",
									timeStyle: "short"
								})}
							</time>
						</dd>
					</div>
					<div>
						<dt>Expires</dt>
						<dd>
							{transcript.expiresAt === null ? (
								"Never"
							) : (
								<time dateTime={transcript.expiresAt}>
									{new Date(transcript.expiresAt).toLocaleString(
										undefined,
										{
											dateStyle: "medium",
											timeStyle: "short"
										}
									)}
								</time>
							)}
						</dd>
					</div>
				</dl>
			</header>
			{isSectioned && (
				<nav className="channel-index" aria-label="Channels">
					{channels.map(channel => (
						<button
							key={channel.id}
							className="channel-index-item"
							onClick={() => jumpTo(channel.firstMessageId)}
						>
							<ChannelIcon size={14} />
							<span className="channel-index-name">{channel.name}</span>
							<span className="channel-index-count">
								{channel.capturedCount}
							</span>
						</button>
					))}
				</nav>
			)}
			{sections.map(section => {
				const summary = section.channelId
					? channelSummaries.get(section.channelId)
					: undefined;

				return (
					<section
						key={`${section.channelId ?? "all"}-${section.messages[0]?.id ?? "empty"}`}
						className={isSectioned ? "channel-section" : undefined}
						aria-label={summary ? `Messages in #${summary.name}` : undefined}
					>
						{summary && (
							<header className="channel-section-header">
								<ChannelIcon size={16} />
								<h2>{summary.name}</h2>
								<code className="channel-section-id">{summary.id}</code>
								<span className="channel-section-count">
									{summary.capturedCount}{" "}
									{summary.capturedCount === 1 ? "message" : "messages"}
								</span>
							</header>
						)}
						<DiscordMessages ref={applyDiscordTheme} className="conversation">
							{section.messages.map((message, index) => {
								const author = transcript.authors[message.authorId];
								const previous = section.messages[index - 1];
								const newDay =
									!previous ||
									new Date(previous.createdAt).toDateString() !==
										new Date(message.createdAt).toDateString();
								const grouped =
									!newDay &&
									!message.referenceId &&
									previous?.authorId === message.authorId &&
									Date.parse(message.createdAt) -
										Date.parse(previous.createdAt) <
										420_000 &&
									!message.context &&
									!previous?.context;
								const reference = message.referenceId
									? messages.get(message.referenceId)?.message
									: null;
								const referenceAuthor = reference
									? transcript.authors[reference.authorId]
									: null;

								return (
									<Fragment key={message.id}>
										{newDay && (
											<div className="date-divider">
												<span>
													{new Date(
														message.createdAt
													).toLocaleDateString(undefined, {
														dateStyle: "long"
													})}
												</span>
											</div>
										)}
										{message.context && (
											<p className="context-label">
												Reply context
											</p>
										)}
										<DiscordMessage
											ref={applyDiscordTheme}
											data-group-start={grouped ? undefined : ""}
											message-body-only={grouped ? "" : undefined}
											id={`message-${message.id}`}
											role="article"
											tabIndex={-1}
											aria-label={`Message by ${author?.name ?? message.authorId}`}
											author={author?.name ?? message.authorId}
											avatar={
												safeTranscriptUrl(author?.avatarUrl) ??
												undefined
											}
											bot={author?.bot ?? false}
											roleColor={
												author?.color &&
												/^#[0-9a-f]{6}$/i.test(author.color)
													? author.color
													: undefined
											}
											timestamp={new Date(
												message.createdAt
											).toLocaleTimeString(undefined, {
												hour: "numeric",
												minute: "2-digit"
											})}
											title={new Date(
												message.createdAt
											).toLocaleString()}
											messageBodyOnly={grouped}
										>
											{message.referenceId &&
												(reference ? (
													<button
														slot="reply"
														className="reply-jump"
														onClick={() =>
															jumpTo(reference.id)
														}
														aria-label="Jump to referenced message"
													>
														<DiscordReply
															ref={applyDiscordTheme}
															author={
																referenceAuthor?.name ??
																reference.authorId
															}
															avatar={
																safeTranscriptUrl(
																	referenceAuthor?.avatarUrl
																) ?? undefined
															}
															bot={
																referenceAuthor?.bot ??
																false
															}
														>
															<Markdown
																text={
																	reference.content ||
																	(reference
																		.attachmentUrls
																		.length
																		? "Attachment"
																		: reference
																					.embeds
																					.length
																			? "Embed"
																			: reference.stickerId
																				? "Sticker"
																				: "Message")
																}
																context="reply"
																mentions={
																	transcript.mentions
																}
															/>
														</DiscordReply>
													</button>
												) : (
													<div
														slot="reply"
														className="missing-reply"
													>
														Referenced message was not
														captured.
													</div>
												))}
											{message.content && (
												<Markdown
													text={message.content}
													mentions={transcript.mentions}
												/>
											)}
											<div
												slot="attachments"
												className="attachments"
											>
												{!isComponentsV2(message.components) &&
													message.attachmentUrls.map(
														(url, attachmentIndex) => (
															<SavedAttachment
																key={
																	attachmentIndex
																}
																url={url}
																media={
																	message
																		.media?.[
																		attachmentIndex
																	] ?? null
																}
																mediaUrls={
																	mediaUrls
																}
															/>
														)
													)}
												{message.stickerId &&
													/^\d{17,20}$/.test(
														message.stickerId
													) && (
														<Media
															url={`https://cdn.discordapp.com/stickers/${message.stickerId}.png`}
															name="Sticker"
														/>
													)}
											</div>
											<div slot="embeds" className="embeds">
												{message.embeds.map(
													(embed, embedIndex) => (
														<Embed
															key={embedIndex}
															embed={embed}
															mentions={
																transcript.mentions
															}
															attachments={
																message.attachmentUrls
															}
														/>
													)
												)}
											</div>
											<div
												slot="components"
												className="components"
											>
												<Components
													components={message.components}
													mentions={transcript.mentions}
													attachments={
														message.attachmentUrls
													}
												/>
											</div>
										</DiscordMessage>
									</Fragment>
								);
							})}
						</DiscordMessages>
					</section>
				);
			})}
			{pageCount > 1 && (
				<nav className="pagination" aria-label="Transcript pages">
					<button disabled={page === 0} onClick={() => changePage(page - 1)}>
						Previous
					</button>
					<span aria-live="polite">
						Page {page + 1} of {pageCount}
					</span>
					<button
						disabled={page + 1 >= pageCount}
						onClick={() => changePage(page + 1)}
					>
						Next
					</button>
				</nav>
			)}
		</main>
	);
}

/**
 * Shows an attachment from Repaint's saved copy when there is one, and says why it's missing when a
 * saved copy was expected.
 *
 * @param props - The attachment and the transcript's saved media.
 * @param props.url - The captured Discord URL.
 * @param props.media - The attachment's saved copy, or why it wasn't saved; null when it never was.
 * @param props.mediaUrls - Signed links to the transcript's saved media, or null when they couldn't load.
 * @returns The attachment.
 */
function SavedAttachment({
	url,
	media,
	mediaUrls
}: {
	url: string;
	media: TranscriptAttachmentMedia | null;
	mediaUrls: Record<string, SavedMediaLink> | null;
}): ReactElement {
	if (!media) return <Attachment url={url} />;

	if ("unsaved" in media) return <Attachment url={url} note="Media not saved: storage full." />;

	if (!mediaUrls) return <Attachment url={url} note="Saved media couldn't be loaded." />;

	const saved = mediaUrls[media.id];

	return saved ? (
		<Attachment url={url} source={saved.url} note={saved.note ?? undefined} />
	) : (
		<Attachment url={url} note="Media wasn't saved, or was removed by storage cleanup." />
	);
}

/**
 * Focuses an archived message without changing the URL's decryption-key fragment.
 *
 * @param id - The message ID whose mounted element should be scrolled into view and focused.
 */
function focusMessage(id: string): void {
	const element = window.document.getElementById(`message-${id}`);
	element?.scrollIntoView({ block: "center" });
	element?.focus({ preventScroll: true });
}

/**
 * Draws Discord's text channel hash.
 *
 * @param props - The icon's options.
 * @param props.size - The icon's width and height in pixels.
 * @returns A decorative hash icon hidden from assistive technology.
 */
function ChannelIcon({ size }: { size: number }): ReactElement {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			aria-hidden="true"
		>
			<path d="M10 3 8 21M16 3l-2 18M4 8h17M3 16h17" />
		</svg>
	);
}

/**
 * Lists the channels a transcript's messages came from, in transcript order.
 *
 * @param transcript - The decrypted transcript.
 * @returns One summary per channel; empty for older transcripts without per-message channels.
 */
function summarizeChannels(transcript: TranscriptDocument): ChannelSummary[] {
	const summaries = new Map<string, ChannelSummary>();

	for (const message of transcript.messages) {
		if (!message.channelId) continue;

		let summary = summaries.get(message.channelId);

		if (!summary) {
			summary = {
				id: message.channelId,
				name: transcript.channels?.[message.channelId] ?? message.channelId,
				firstMessageId: message.id,
				capturedCount: 0
			};
			summaries.set(message.channelId, summary);
		}

		if (!message.context) summary.capturedCount++;
	}

	return [...summaries.values()];
}

/**
 * Splits a page into runs of consecutive messages from the same channel.
 *
 * @param messages - The page's messages, already grouped by channel.
 * @returns The runs in page order.
 */
function splitSections(messages: readonly TranscriptMessage[]): ChannelSection[] {
	const sections: ChannelSection[] = [];

	for (const message of messages) {
		const channelId = message.channelId ?? null;
		const last = sections.at(-1);

		if (last && last.channelId === channelId) {
			last.messages.push(message);
		} else {
			sections.push({ channelId, messages: [message] });
		}
	}

	return sections;
}
