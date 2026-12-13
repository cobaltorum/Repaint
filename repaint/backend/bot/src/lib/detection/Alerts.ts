import {
	CoveredMediaSchema,
	SignalTextContentSchema,
	isReviewable,
	isWithheldEvidence
} from "@repaint/config";
import {
	DB,
	DetectionActorType,
	DetectionCase,
	DetectionCaseEventType,
	DetectionCaseStatus,
	DetectionSubjectType,
	MessageDeletionSource
} from "@repaint/database";
import { describeDeleter } from "@repaint/responses";
import { Kysely } from "kysely";
import {
	STATUS_TEXT,
	actionName,
	actionState,
	describeGap,
	isShownAction,
	OUTSIDE_DELETION,
	readDeletedIds
} from "@lib/detection/Cases.js";
import { isDiscordMediaURL, MediaReference, mediaKey } from "@lib/detection/content/Media.js";
import { MESSAGE_TEXT_INPUT } from "@lib/detection/content/Scanner.js";
import { skipReasons } from "@lib/detection/Skips.js";

/**
 * How long where a webhook posts is remembered, in milliseconds.
 */
export const WEBHOOK_CACHE_MS = 10 * 60_000;

/**
 * The most webhooks remembered.
 */
const MAX_CACHED_WEBHOOKS = 1_000;

/**
 * A saved alert webhook.
 */
export interface AlertWebhook {
	/** The webhook's URL, with its token. */
	readonly url: string;

	/** The channel the settings say it posts to. */
	readonly channel_id: string;
}

/**
 * Why a set alert channel can't be used.
 *
 * - `webhook_missing`: the webhook was deleted, or its URL isn't one.
 * - `wrong_channel`: the webhook posts to a different channel or server than the settings say.
 * - `not_age_restricted`: the channel isn't age-restricted.
 * - `not_owned`: Repaint didn't create the webhook, so its messages couldn't carry review buttons.
 * - `unavailable`: Discord couldn't be asked, or the channel isn't known.
 */
export type AlertChannelProblem =
	"webhook_missing" | "wrong_channel" | "not_age_restricted" | "not_owned" | "unavailable";

/**
 * Whether a server's alert channel is unset, usable, or can't be used.
 */
export type AlertChannelState =
	| { readonly status: "unset" }
	| { readonly status: "ready"; readonly channelId: string }
	| { readonly status: "paused"; readonly problem: AlertChannelProblem };

/**
 * Where Discord says a webhook posts.
 */
export interface FetchedWebhook {
	/** Its server, if it has one. */
	readonly guildId: string | null;

	/** Its channel. */
	readonly channelId: string;

	/** The application that created it, if one did. */
	readonly applicationId: string | null;
}

/**
 * What checking alert channels needs from Discord.
 */
export interface AlertChannelDependencies {
	/**
	 * Gets where a webhook posts.
	 *
	 * @param url The webhook's URL.
	 * @returns Where it posts, or null when Discord says it doesn't exist.
	 */
	fetchWebhook(url: string): Promise<FetchedWebhook | null>;

	/**
	 * Gets Repaint's own application ID.
	 *
	 * @returns The ID.
	 */
	applicationId(): string;

	/**
	 * Gets a channel as Discord has it now.
	 *
	 * @param channelId The channel.
	 * @returns Its server and whether it's age-restricted, or null when it isn't known.
	 */
	channel(channelId: string): { readonly guildId: string; readonly nsfw: boolean } | null;

	/**
	 * Reads the clock.
	 *
	 * @returns The current time in milliseconds.
	 */
	now(): number;
}

/**
 * Where a webhook posts, as last read.
 */
interface Destination {
	/** When to ask Discord again, in milliseconds since the epoch. */
	readonly expiresAt: number;

	/** The webhook's server. */
	readonly guildId: string;

	/** The webhook's channel. */
	readonly channelId: string;

	/** Whether Repaint's application created it. */
	readonly isOwned: boolean;
}

/**
 * Checks each server's alert channel: the one place flagged content may be posted or linked, which
 * Discord must age-restrict. It's the channel the webhook really posts to that's checked, not only
 * the one the settings name. Where a webhook posts is remembered for a while; whether its channel
 * is age-restricted is read every time.
 */
export class AlertChannels {
	/**
	 * Where each webhook posts, by server and URL.
	 */
	private readonly _destinations = new Map<string, Destination>();

	/**
	 * What checking needs from Discord.
	 */
	private readonly _dependencies: AlertChannelDependencies;

	/**
	 * @param dependencies What checking needs from Discord.
	 */
	public constructor(dependencies: AlertChannelDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Checks a server's alert channel.
	 *
	 * @param guildId The server.
	 * @param webhook Its saved alert webhook, if any.
	 * @param options Whether to ask Discord again about the webhook.
	 * @returns The channel's state. Anything that can't be confirmed pauses it.
	 */
	public async check(
		guildId: string,
		webhook: AlertWebhook | null,
		options: { readonly fresh?: boolean } = {}
	): Promise<AlertChannelState> {
		if (!webhook) return { status: "unset" };

		const destination = await this._destination(guildId, webhook, options.fresh ?? false);

		if (!destination) return { status: "paused", problem: "webhook_missing" };
		if (destination === "unavailable") return { status: "paused", problem: "unavailable" };
		if (destination.guildId !== guildId || destination.channelId !== webhook.channel_id)
			return { status: "paused", problem: "wrong_channel" };
		if (!destination.isOwned) return { status: "paused", problem: "not_owned" };

		const channel = this._dependencies.channel(destination.channelId);

		if (!channel || channel.guildId !== guildId)
			return { status: "paused", problem: "unavailable" };

		return channel.nsfw
			? { status: "ready", channelId: destination.channelId }
			: { status: "paused", problem: "not_age_restricted" };
	}

	/**
	 * Forgets where a channel's webhooks post, after Discord says they changed.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 */
	public invalidate(guildId: string, channelId: string): void {
		for (const [key, destination] of this._destinations)
			if (destination.guildId === guildId && destination.channelId === channelId)
				this._destinations.delete(key);
	}

	/**
	 * Gets where a webhook posts, from memory or from Discord.
	 *
	 * @param guildId The server.
	 * @param webhook The webhook.
	 * @param isFresh Whether to ask Discord even when it's remembered.
	 * @returns Where it posts, null when it doesn't exist, or `unavailable` when Discord couldn't
	 * be asked.
	 */
	private async _destination(
		guildId: string,
		webhook: AlertWebhook,
		isFresh: boolean
	): Promise<Destination | null | "unavailable"> {
		const key = `${guildId}:${webhook.url}`;
		const remembered = isFresh ? undefined : this._destinations.get(key);

		if (remembered && remembered.expiresAt > this._dependencies.now()) return remembered;

		let fetched: FetchedWebhook | null;

		try {
			fetched = await this._dependencies.fetchWebhook(webhook.url);
		} catch {
			return "unavailable";
		}

		if (!fetched) return null;

		const destination: Destination = {
			expiresAt: this._dependencies.now() + WEBHOOK_CACHE_MS,
			guildId: fetched.guildId ?? "",
			channelId: fetched.channelId,
			isOwned: fetched.applicationId === this._dependencies.applicationId()
		};

		this._destinations.delete(key);
		this._destinations.set(key, destination);

		if (this._destinations.size > MAX_CACHED_WEBHOOKS) {
			const oldest = this._destinations.keys().next().value;

			if (oldest !== undefined) this._destinations.delete(oldest);
		}

		return destination;
	}
}

/**
 * The most signals an alert reads, the newest first, as evaluation does.
 */
const MAX_SIGNALS = 200;

/**
 * The most flagged messages an alert shows.
 */
const MAX_MESSAGES = 3;

/**
 * The most characters of one message's text an alert quotes, so every shown one fits.
 */
const MAX_QUOTED_TEXT = 300;

/**
 * The most characters each part of an alert holds. Together they stay within the 4,000 characters
 * of text a Discord card can hold. Flagged text gives up the room file links take.
 */
const PART_LENGTHS = {
	content: 1_500,
	media: 600,
	signals: 500,
	actions: 600,
	deletions: 400,
	notChecked: 400
} as const;

/**
 * The response for each state of a case.
 */
export const ALERT_RESPONSES = {
	[DetectionCaseStatus.Open]: "detection.alert_open",
	[DetectionCaseStatus.AutoResolved]: "detection.alert_auto_resolved",
	[DetectionCaseStatus.Confirmed]: "detection.alert_confirmed",
	[DetectionCaseStatus.Dismissed]: "detection.alert_dismissed",
	[DetectionCaseStatus.Expired]: "detection.alert_expired"
} as const;

/**
 * What building an alert reads.
 */
export interface AlertSources {
	/** The database. */
	readonly database: Kysely<DB>;

	/**
	 * Gets the name a server knows a signal kind by.
	 *
	 * @param guildId The server.
	 * @param kind The kind.
	 * @returns The name.
	 */
	kindLabel(guildId: string, kind: string): Promise<string>;

	/**
	 * Gets the files a flagged message holds now, with links Discord gave out just now.
	 *
	 * @param guildId The server.
	 * @param channelId The message's channel.
	 * @param messageId The message.
	 * @returns The files, or null when the message can't be read.
	 */
	messageFiles(
		guildId: string,
		channelId: string,
		messageId: string
	): Promise<readonly MediaReference[] | null>;
}

/**
 * How an alert is built.
 */
export interface AlertOptions {
	/** The role mentions, or null for none. */
	readonly mentions: string | null;

	/**
	 * What takes the place of all flagged text, when none may be shown. Such an alert has no review
	 * controls, since nobody reviews what they can't see.
	 */
	readonly withoutContent?: string;
}

/**
 * A case alert's variables, and whether they hold any flagged text.
 */
export interface BuiltAlert {
	/** The response's variables. */
	readonly variables: AlertVariables;

	/** Whether the alert quotes flagged text or links flagged files. */
	readonly showsContent: boolean;
}

/**
 * The variables of a case alert's response.
 */
export interface AlertVariables {
	readonly detection_case_id: number;
	readonly detection_flow_name: string;
	readonly detection_target: string;
	readonly detection_content: string | null;
	readonly detection_media: string | null;
	readonly detection_signals: string;
	readonly detection_status: string;
	readonly detection_score: number;
	readonly detection_actions: string | null;
	readonly detection_deletions: string | null;
	readonly detection_not_checked: string | null;
	readonly detection_mentions: string | null;
	readonly detection_member_id: string | null;
	readonly detection_is_reviewable: string | null;
	readonly detection_can_confirm: string | null;
	readonly detection_can_confirm_deleting: string | null;
	readonly detection_can_punish: string | null;
	readonly detection_reviewer_id: string | null;
	readonly detection_opened_timestamp: number;
	readonly detection_updated_timestamp: number;
}

/**
 * One flagged signal, as far as an alert needs it.
 */
interface AlertSignal {
	readonly id: number;
	readonly kind: string;
	readonly subject_type: DetectionSubjectType;
	readonly subject_id: string;
	readonly channel_id: string | null;
	readonly member_id: string | null;
	readonly confidence: number;
	readonly fallback: boolean;
	readonly evidence: unknown;
	readonly content: unknown;
	readonly content_removed_at: Date | null;
}

/**
 * A flagged message and the signals about it.
 */
interface FlaggedMessage {
	/** The message. */
	readonly id: string;

	/** Its channel. */
	readonly channelId: string;

	/** The signals about it. */
	readonly signals: readonly AlertSignal[];
}

/**
 * Builds a case alert's variables. It decides what flagged content may appear: text only as
 * AI Auto Moderation kept it, and only inside a code block. It's only used for the age-restricted
 * alert channel, which the publisher checks first.
 *
 * @param sources What to read from.
 * @param detectionCase The case.
 * @param options How to build it.
 * @returns The variables, and whether they hold flagged text.
 */
export async function buildAlert(
	sources: AlertSources,
	detectionCase: DetectionCase,
	options: AlertOptions
): Promise<BuiltAlert> {
	const { guild_id: guildId, id: caseId } = detectionCase;
	const signals: AlertSignal[] = await sources.database
		.selectFrom("DetectionCaseSignal as link")
		.innerJoin("DetectionSignal as signal", join =>
			join
				.onRef("signal.guild_id", "=", "link.guild_id")
				.onRef("signal.id", "=", "link.signal_id")
		)
		.select([
			"signal.id",
			"signal.kind",
			"signal.subject_type",
			"signal.subject_id",
			"signal.channel_id",
			"signal.member_id",
			"signal.confidence",
			"signal.fallback",
			"signal.evidence",
			"signal.content",
			"signal.content_removed_at"
		])
		.where("link.guild_id", "=", guildId)
		.where("link.case_id", "=", caseId)
		.orderBy("signal.observed_at", "desc")
		.orderBy("signal.id", "desc")
		.limit(MAX_SIGNALS)
		.execute();
	const actions = await sources.database
		.selectFrom("DetectionAction")
		.selectAll()
		.where("guild_id", "=", guildId)
		.where("case_id", "=", caseId)
		.orderBy("created_at")
		.orderBy("position")
		.execute();
	const deletions = await sources.database
		.selectFrom("DetectionCaseEvent")
		.select(["actor_id", "data"])
		.where("guild_id", "=", guildId)
		.where("case_id", "=", caseId)
		.where("type", "=", DetectionCaseEventType.ModeratorAction)
		.orderBy("id")
		.execute();
	const messages = flaggedMessages(signals);
	const media =
		options.withoutContent === undefined
			? await linkFiles(sources, guildId, messages.slice(0, MAX_MESSAGES))
			: null;
	const content = describeContent(
		guildId,
		{ messages, profiles: flaggedProfiles(signals) },
		options.withoutContent,
		PART_LENGTHS.content - (media?.length ?? 0)
	);
	// Counts every signal, as confirming does, not only those shown.
	const isWithheld = signals.some(signal => isWithheldEvidence(signal.evidence));
	// Nobody reviews a case from an alert that can't show its content.
	const canReview = options.withoutContent === undefined && isReviewable(detectionCase.status);
	const reviewerId =
		detectionCase.closed_by_type === DetectionActorType.Moderator
			? detectionCase.closed_by_id
			: null;
	const variables: AlertVariables = {
		detection_case_id: caseId,
		detection_flow_name: detectionCase.flow_name,
		detection_target: describeTarget(detectionCase),
		detection_content: content,
		detection_media: media,
		detection_signals:
			limitLines(
				await describeSignals(sources, guildId, signals),
				", ",
				PART_LENGTHS.signals
			) || "None",
		detection_status: STATUS_TEXT[detectionCase.status],
		detection_score: detectionCase.score,
		detection_actions:
			limitLines(
				actions
					.filter(action => isShownAction(action.type))
					.map(action => `${actionName(action)}: ${actionState(action)}`),
				"\n",
				PART_LENGTHS.actions
			) || null,
		detection_deletions:
			limitLines(deletions.flatMap(describeDeletion), "\n", PART_LENGTHS.deletions) || null,
		detection_not_checked:
			limitLines(
				await describeGaps(sources, guildId, signals, messages),
				"\n",
				PART_LENGTHS.notChecked
			) || null,
		detection_mentions: options.mentions,
		detection_member_id: detectionCase.member_id,
		detection_is_reviewable: canReview ? "yes" : null,
		detection_can_confirm: canReview && !isWithheld ? "yes" : null,
		detection_can_confirm_deleting: canReview && isWithheld ? "yes" : null,
		detection_can_punish: canReview && detectionCase.member_id ? "yes" : null,
		detection_reviewer_id: reviewerId,
		detection_opened_timestamp: Math.floor(detectionCase.opened_at.getTime() / 1_000),
		detection_updated_timestamp: Math.floor(detectionCase.updated_at.getTime() / 1_000)
	};

	return {
		variables,
		showsContent:
			options.withoutContent === undefined &&
			(Boolean(content?.includes("```")) || media !== null)
	};
}

/**
 * Says who deleted flagged messages, for a history entry that records it.
 *
 * @param entry The entry's actor and data.
 * @returns A line, or none when the entry deleted nothing.
 */
function describeDeletion(entry: { actor_id: string | null; data: unknown }): string[] {
	const count = readDeletedIds(entry.data).length;
	const data = entry.data as object;

	if (!count) return [];

	const messages = `${count} message${count === 1 ? "" : "s"}`;

	if (Reflect.get(data, "action") !== OUTSIDE_DELETION) {
		const place = Reflect.get(data, "through") === "dashboard" ? "the dashboard" : "the alert";

		return [`<@${entry.actor_id}> deleted ${messages} from ${place}`];
	}

	const source: unknown = Reflect.get(data, "source");
	const deletedBy: unknown = Reflect.get(data, "deleted_by");

	return [
		`${messages} deleted by ${describeDeleter(
			Object.values(MessageDeletionSource).find(known => known === source) ?? null,
			typeof deletedBy === "string" ? deletedBy : null
		)}`
	];
}

/**
 * Quotes text in a code block, where Discord reads no formatting, links, or mentions. Backticks
 * that would end the block are kept apart.
 *
 * @param text The text.
 * @returns The code block.
 */
export function quote(text: string): string {
	const cut = text.length > MAX_QUOTED_TEXT ? `${text.slice(0, MAX_QUOTED_TEXT - 1)}…` : text;
	const safe = cut.replace(/`(?=`)/g, "`​");

	return `\`\`\`\n${safe.endsWith("`") ? `${safe}​` : safe}\n\`\`\``;
}

/**
 * Shows the flagged messages, the most recently flagged first.
 *
 * @param guildId The server.
 * @param messages The flagged messages.
 * @param withoutContent What takes their place when none may be shown.
 * @param length The most characters it may take.
 * @returns The text, or null when the case flagged no message.
 */
function describeContent(
	guildId: string,
	flagged: {
		readonly messages: readonly FlaggedMessage[];
		readonly profiles: readonly FlaggedProfile[];
	},
	withoutContent: string | undefined,
	length: number
): string | null {
	const { messages, profiles } = flagged;

	if (withoutContent !== undefined) return withoutContent;
	if (!messages.length && !profiles.length) return null;

	const shown = messages.slice(0, MAX_MESSAGES);
	const shownProfiles = profiles.slice(0, MAX_MESSAGES);
	const unshown = [
		...(messages.length > shown.length
			? [`${messages.length - shown.length} more flagged messages`]
			: []),
		...(profiles.length > shownProfiles.length
			? [`${profiles.length - shownProfiles.length} more profile changes`]
			: [])
	];
	const more = unshown.length ? `\n…and ${unshown.join(" and ")}.` : "";

	return `${limitLines(
		[
			...shownProfiles.map(describeProfile),
			...shown.map(message => describeMessage(guildId, message))
		],
		"\n",
		length - more.length
	)}${more}`;
}

/**
 * Names who or what a case is about.
 *
 * @param detectionCase The case.
 * @returns The description.
 */
function describeTarget(detectionCase: DetectionCase): string {
	const id = detectionCase.subject_id;

	if (detectionCase.member_id)
		return `<@${detectionCase.member_id}> (\`${detectionCase.member_id}\`)`;
	if (detectionCase.subject_type === DetectionSubjectType.Channel) return `<#${id}> (\`${id}\`)`;

	return detectionCase.subject_type === DetectionSubjectType.Server
		? "This server"
		: `\`${id}\``;
}

/**
 * Groups signals by the message they're about.
 *
 * @param signals The signals, the newest first.
 * @returns The messages, the most recently flagged first.
 */
function flaggedMessages(signals: readonly AlertSignal[]): FlaggedMessage[] {
	const messages = new Map<string, { channelId: string; signals: AlertSignal[] }>();

	for (const signal of signals) {
		if (signal.subject_type !== DetectionSubjectType.Message || !signal.channel_id) continue;

		const message = messages.get(signal.subject_id) ?? {
			channelId: signal.channel_id,
			signals: []
		};

		message.signals.push(signal);
		messages.set(signal.subject_id, message);
	}

	return [...messages].map(([id, message]) => ({ id, ...message }));
}

/**
 * Reads one field of a signal's evidence.
 *
 * @param signal The signal.
 * @param field The field.
 * @returns Its value, if the evidence has it.
 */
function evidenceField(signal: AlertSignal, field: string): unknown {
	const { evidence } = signal;

	if (typeof evidence !== "object" || evidence === null) return undefined;

	return Object.entries(evidence).find(([key]) => key === field)?.[1];
}

/**
 * Reads why a signal's content was withheld.
 *
 * @param signal The signal.
 * @returns The reason, if its evidence names one.
 */
function withheldReason(signal: AlertSignal): unknown {
	return evidenceField(signal, "withheld");
}

/**
 * Links the files a cleared image screen covered, as each message holds them now, hidden until
 * clicked. A message with any file screened as sexual, or whose content is no longer kept, has
 * none linked, and a message that can't be read is left out, never the alert.
 *
 * @param sources What to read from.
 * @param guildId The server.
 * @param messages The flagged messages shown.
 * @returns The links, or null when there are none.
 */
async function linkFiles(
	sources: AlertSources,
	guildId: string,
	messages: readonly FlaggedMessage[]
): Promise<string | null> {
	const links: string[] = [];

	for (const message of messages) {
		const screens = message.signals.map(signal => evidenceField(signal, "images"));

		if (screens.includes("sexual") || screens.includes("sexual_minors")) continue;
		if (message.signals.some(signal => signal.content_removed_at)) continue;

		const covered = new Set(
			message.signals.flatMap(signal => {
				const files = CoveredMediaSchema.safeParse(evidenceField(signal, "media"));

				return evidenceField(signal, "images") === "cleared" && files.success
					? files.data
					: [];
			})
		);

		if (!covered.size) continue;

		const files = await sources
			.messageFiles(guildId, message.channelId, message.id)
			.catch(() => null);

		for (const { url } of files ?? []) {
			if (!isDiscordMediaURL(url) || !covered.has(mediaKey(url))) continue;

			// Kept inside the link's brackets and the spoiler, whatever the URL holds.
			const safe = url.replace(
				/[()|\s]/g,
				character => `%${character.charCodeAt(0).toString(16).padStart(2, "0")}`
			);

			links.push(`||[File ${links.length + 1}](${safe})||`);
		}
	}

	return limitLines(links, " ", PART_LENGTHS.media) || null;
}

/**
 * A member's flagged profile, and the signals about it.
 */
interface FlaggedProfile {
	/** The member. */
	readonly memberId: string;

	/** The signals about their profile. */
	readonly signals: readonly AlertSignal[];
}

/**
 * Groups the signals about members' profiles by member.
 *
 * @param signals The signals, the newest first.
 * @returns The profiles, the most recently flagged first.
 */
function flaggedProfiles(signals: readonly AlertSignal[]): FlaggedProfile[] {
	const profiles = new Map<string, AlertSignal[]>();

	for (const signal of signals) {
		if (
			signal.subject_type !== DetectionSubjectType.Member ||
			!isProfileEvidence(signal.evidence)
		)
			continue;

		profiles.set(signal.subject_id, [...(profiles.get(signal.subject_id) ?? []), signal]);
	}

	return [...profiles].map(([memberId, found]) => ({ memberId, signals: found }));
}

/**
 * Checks whether a signal was read from a member's profile.
 *
 * @param evidence The signal's evidence.
 * @returns Whether it was.
 */
export function isProfileEvidence(evidence: unknown): boolean {
	return (
		typeof evidence === "object" &&
		evidence !== null &&
		Array.isArray(Reflect.get(evidence, "account_surfaces"))
	);
}

/**
 * Shows one flagged message: a link to it, and its text where it may be shown. What any of its
 * signals withheld is withheld from all of them.
 *
 * @param guildId The server.
 * @param message The message.
 * @returns The description.
 */
function describeMessage(guildId: string, message: FlaggedMessage): string {
	const link = `[Jump to message](https://discord.com/channels/${guildId}/${message.channelId}/${message.id}) in <#${message.channelId}>`;
	const text = describeText(message.signals);

	return text ? `${link}\n${text}` : link;
}

/**
 * Shows one flagged profile change: whose it is, and its text where it may be shown.
 *
 * @param profile The profile change.
 * @returns The description.
 */
function describeProfile(profile: FlaggedProfile): string {
	return `Profile of <@${profile.memberId}>\n${describeText(profile.signals) ?? "No text to show."}`;
}

/**
 * Shows the text of signals about one message or profile, where it may be shown. What any of them
 * withheld is withheld from all of them.
 *
 * @param signals The signals.
 * @returns The text, or null when there's none to show.
 */
function describeText(signals: readonly AlertSignal[]): string | null {
	const withheld = signals.map(withheldReason);

	if (withheld.includes("sexual_minors"))
		return "Text withheld: flagged as sexual content involving minors.";
	if (withheld.includes("unchecked")) return "Text withheld: it couldn't be screened.";

	for (const signal of signals) {
		const content = SignalTextContentSchema.safeParse(signal.content);

		if (content.success && content.data.text) return quote(content.data.text);
	}

	return signals.some(signal => signal.content_removed_at) ? "Text no longer kept." : null;
}

/**
 * Describes what was detected: each kind once, with its highest confidence.
 *
 * @param sources What to read from.
 * @param guildId The server.
 * @param signals The signals.
 * @returns One line per kind.
 */
async function describeSignals(
	sources: AlertSources,
	guildId: string,
	signals: readonly AlertSignal[]
): Promise<string[]> {
	const kinds = new Map<string, { confidence: number; count: number; isFallback: boolean }>();

	for (const signal of signals) {
		const found = kinds.get(signal.kind);

		kinds.set(signal.kind, {
			confidence: Math.max(found?.confidence ?? 0, signal.confidence),
			count: (found?.count ?? 0) + 1,
			isFallback: (found?.isFallback ?? true) && signal.fallback
		});
	}

	return Promise.all(
		[...kinds].map(async ([kind, { confidence, count, isFallback }]) => {
			const details = [
				`${Math.round(confidence * 100)}% confident`,
				...(count > 1 ? [`${count} times`] : []),
				...(isFallback ? ["fallback result"] : [])
			];

			return `${await sources.kindLabel(guildId, kind)} (${details.join(", ")})`;
		})
	);
}

/**
 * Lists what couldn't be checked about the case's signals and messages.
 *
 * @param sources What to read from.
 * @param guildId The server.
 * @param signals The signals.
 * @param messages The flagged messages.
 * @returns One line per check and reason.
 */
async function describeGaps(
	sources: AlertSources,
	guildId: string,
	signals: readonly AlertSignal[],
	messages: readonly FlaggedMessage[]
): Promise<string[]> {
	if (!signals.length) return [];

	const gaps = await sources.database
		.selectFrom("DetectionGap")
		.select(["input", "reason"])
		.where("guild_id", "=", guildId)
		.where(eb =>
			eb.or([
				eb(
					"signal_id",
					"in",
					signals.map(signal => signal.id)
				),
				...(messages.length
					? [
							eb.and([
								eb("subject_type", "=", DetectionSubjectType.Message),
								eb(
									"subject_id",
									"in",
									messages.map(message => message.id)
								)
							])
						]
					: [])
			])
		)
		.orderBy("input")
		.execute();
	// Messages that weren't scanned are listed apart from other gaps.
	const skipped = await skipReasons(
		sources.database,
		guildId,
		messages.map(message => ({
			id: message.id,
			authorId: message.signals[0]?.member_id ?? null
		}))
	);
	const all = [...gaps, ...skipped.map(reason => ({ input: MESSAGE_TEXT_INPUT, reason }))];

	return [...new Set(all.map(describeGap))];
}

/**
 * Joins as many whole items as fit, saying how many didn't.
 *
 * @param items The items.
 * @param separator What goes between them.
 * @param length The longest the result may be.
 * @returns The joined items.
 */
function limitLines(items: readonly string[], separator: string, length: number): string {
	let joined = "";

	for (const [index, item] of items.entries()) {
		const next = joined ? `${joined}${separator}${item}` : item;
		const left = items.length - index - 1;

		// Room is kept to say what was left out.
		if (next.length > length - (left ? 20 : 0))
			return `${joined}${separator}…${items.length - index} more`;

		joined = next;
	}

	return joined;
}
