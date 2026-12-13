import fs from "node:fs";
import YAML from "yaml";
import { Snowflake, MessageReferenceType } from "@discordjs/core";
import {
	captureException,
	consoleIntegration,
	flush as flushSentry,
	init,
	nodeContextIntegration
} from "@sentry/node";
import { Client } from "@repaint/discord-core";
import { explainBotError, BotErrorManager } from "@lib/BotErrors.js";
import { log, flushLogger, hideWebhookTokens } from "@root/Runtime.js";
import { Env } from "@root/Env.js";

/**
 * Reads a YAML file from the given path and returns the parsed content.
 *
 * @param path The path to the YAML file.
 * @returns The parsed content of the YAML file.
 */
export function readYamlFile<T>(path: string): T {
	const content = fs.readFileSync(path, "utf-8");
	return YAML.parse(content) as T;
}

/**
 * Reads the application ID from a bot token, whose first segment is the ID in base64.
 *
 * @param token The bot token.
 * @returns The application ID.
 */
export function getApplicationIdFromToken(token: string): Snowflake {
	return Buffer.from(token.split(".")[0]!, "base64").toString("utf8");
}

/**
 * Checks whether a Discord REST failure represents a missing resource.
 *
 * @param error The thrown REST error.
 * @returns Whether Discord responded with HTTP 404.
 */
export function isDiscordNotFoundError(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && "status" in error && error.status === 404
	);
}

/**
 * The error code Discord returns for a direct message to someone who shares no server with Repaint.
 */
const NO_MUTUAL_SERVER_ERROR_CODE = 50_278;

/**
 * Checks whether Discord refused a direct message because the recipient shares no server with
 * Repaint, as happens for someone who just left.
 *
 * @param error The thrown REST error.
 * @returns Whether Discord refused the message for that reason.
 */
export function isNoMutualServerError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === NO_MUTUAL_SERVER_ERROR_CODE
	);
}

/**
 * The channel flag Discord sets on a channel Repaint can't view, whose name, overwrites, and other
 * settings it replaces with placeholders. discord-api-types doesn't name it yet.
 */
const OBFUSCATED_CHANNEL_FLAG = 1n << 17n;

/**
 * Checks whether Discord sent a channel's settings as placeholders, as it does for one Repaint can't
 * view. Only the flag tells; the placeholder name shouldn't be relied on.
 *
 * @param channel The channel.
 * @returns Whether its name, overwrites, and other settings aren't the real ones.
 */
export function isHiddenChannel(channel: {
	readonly flags?: { readonly bitField: bigint } | null;
}): boolean {
	return ((channel.flags?.bitField ?? 0n) & OBFUSCATED_CHANNEL_FLAG) !== 0n;
}

/**
 * Gets a channel's name, unless Repaint doesn't know it because the name is a placeholder.
 *
 * @param channel The channel.
 * @returns Its name, or null for a hidden channel or one without a name.
 */
export function getKnownChannelName(
	channel: {
		readonly flags?: { readonly bitField: bigint } | null;
		readonly name?: string | null;
	} | null
): string | null {
	return channel && !isHiddenChannel(channel) ? (channel.name ?? null) : null;
}

/**
 * Credentials extracted from a Discord webhook URL.
 */
export interface DiscordWebhookCredentials {
	/**
	 * The webhook's Discord ID.
	 */
	readonly id: Snowflake;

	/**
	 * The token used to execute the webhook.
	 */
	readonly token: string;
}

/**
 * Extracts webhook credentials from a Discord webhook URL.
 *
 * @param webhookURL The Discord webhook URL to parse.
 * @returns The webhook credentials, or null when the URL is absent or malformed.
 */
export function parseDiscordWebhookURL(
	webhookURL: string | null | undefined
): DiscordWebhookCredentials | null {
	if (!webhookURL) return null;

	const [, id, token] = webhookURL.match(/\/webhooks\/(\d+)\/([^/?#]+)/) ?? [];
	return id && token ? { id, token } : null;
}

/**
 * Additional context attached to a captured exception.
 */
export type ExceptionContext = Record<string, unknown> & {
	user?: { id: string; username: string };
	guild_id?: string;
	channel_id?: string;
};

/**
 * Preserves known guild-level Discord failures in the dashboard; logs unexpected errors and reports them to Sentry.
 *
 * @param error The thrown value to report.
 * @param message The message written to the application log.
 * @param context Additional diagnostic context for the log and Sentry event.
 * @returns A bot error reference, or the Sentry event ID for an application error.
 */
export function captureError(error: unknown, message: string, context?: ExceptionContext): string;

/**
 * Preserves known guild-level Discord failures in the dashboard; logs unexpected errors and reports them to Sentry.
 *
 * @param error The thrown value to report.
 * @param context Additional diagnostic context for the log and Sentry event.
 * @returns A bot error reference, or the Sentry event ID for an application error.
 */
export function captureError(error: unknown, context?: ExceptionContext): string;

export function captureError(
	error: unknown,
	messageOrContext?: string | ExceptionContext,
	maybeContext?: ExceptionContext
): string {
	const message = typeof messageOrContext === "string" ? messageOrContext : undefined;
	const context = typeof messageOrContext === "string" ? maybeContext : messageOrContext;

	const guildId = context?.guildId ?? context?.guild_id;
	const explained = explainBotError(error);

	if (explained && typeof guildId === "string" && /^\d{17,20}$/.test(guildId)) {
		const field = (key: string): string | undefined =>
			typeof context?.[key] === "string" ? (context[key] as string) : undefined;

		const action = (field("action") ?? field("commandName"))
			?.replace(/[^a-zA-Z0-9_-]/g, "")
			.slice(0, 64);
		const operation = message ?? "Discord operation failed.";
		const id = BotErrorManager.record({
			...explained,
			guildId,
			operation: action ? `${operation} (${action})` : operation,
			channelId: field("channelId") ?? field("channel_id"),
			targetId: field("targetId") ?? field("target_id"),
			responseKey: field("responseKey"),
			ruleId: field("ruleId")
		});

		return `bot:${id}`;
	}

	const normalized = normalizeError(error);
	const { user, ...extra } = context ?? {};

	const sentryId = captureException(normalized, { user, extra });

	log.error(
		{
			err: normalized,
			...(user ? { user } : {}),
			sentryId,
			...extra
		},
		message ?? "An unexpected error occurred."
	);

	return sentryId;
}

/**
 * Converts an unknown thrown value into an Error instance.
 *
 * @param error The thrown value to normalize.
 * @returns The original Error or an Error containing the thrown value.
 */
function normalizeError(error: unknown): Error {
	return error instanceof Error
		? error
		: new Error(`A non-Error value was thrown: ${stringifyError(error)}`, { cause: error });
}

/**
 * Converts an unknown value into a string representation.
 *
 * @param value The value to stringify.
 * @returns A string representation of the value.
 */
function stringifyError(value: unknown): string {
	if (typeof value === "string") return value;

	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

/**
 * Initializes Sentry error tracking.
 *
 * @param env The validated process environment.
 */
export function initSentry(env: Env): void {
	init({
		dsn: env.SENTRY_DSN,
		tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE,
		integrations: [consoleIntegration(), nodeContextIntegration()],
		// A failed request's URL can hold a webhook's token.
		beforeSend: event => JSON.parse(hideWebhookTokens(JSON.stringify(event))) as typeof event,
		beforeSendTransaction: event =>
			JSON.parse(hideWebhookTokens(JSON.stringify(event))) as typeof event
	});
}

/**
 * Flushes pending Sentry events and application logs.
 */
export async function flushObservability(): Promise<void> {
	await Promise.allSettled([flushSentry(), flushLogger()]);
}

/**
 * Cleans Discord mentions in message content for logging.
 *
 * @param content The message content to clean.
 * @param client The Client client used to resolve cached entities.
 * @param guildId The ID of the guild the message was sent in, if applicable.
 * @returns The cleaned message content.
 */
export function cleanMessageContent(content: string, client: Client, guildId?: Snowflake): string {
	return content
		.replace(/<(a?):([^:\n\r]+):(\d{17,19})>/g, "<$1\\:$2\\:$3>")
		.replace(/<@!?(\d{17,19})>/g, "<@$1> ($1)")
		.replaceAll(
			/<(?:(@[!&]?|#)|(?:\/([-_\p{L}\p{N}\p{sc=Deva}\p{sc=Thai} ]+):)|(?:a?:([\w]+):))(\d{17,19})>/gu,
			(match, type: string, commandName: string, emojiName: string, id: Snowflake) => {
				if (commandName) return `/${commandName}`;
				if (emojiName) return `:${emojiName}:`;

				switch (type) {
					case "@":
					case "@!": {
						const member = guildId
							? client.state.members.get(`${guildId}:${id}`)
							: undefined;
						if (member) {
							return `@${member.nickname ?? member.user.globalName ?? member.user.username}`;
						}

						const user = client.state.users.get(id);
						return user ? `@${user.globalName ?? user.username}` : match;
					}

					case "@&": {
						if (!guildId) return match;

						const role = client.state.roles.get(id);
						return role ? `@${role.name}` : match;
					}

					case "#": {
						const channel = client.state.channels.get(id);
						const name =
							channel && "name" in channel
								? getKnownChannelName(channel)
								: null;
						return name === null ? match : `#${name}`;
					}

					default:
						return match;
				}
			}
		);
}

/**
 * Crops a string if it exceeds the given length
 *
 * @param str - The string to crop
 * @param maxLength - The maximum length of the string
 * @returns The cropped string (if it exceeds the maximum length)
 */
export function truncate(str: string, maxLength: number): string {
	if (str.length > maxLength) {
		const croppedStr = str.slice(0, maxLength - 23);
		return `${croppedStr}…(${str.length - croppedStr.length} more characters)`;
	}

	return str;
}

/**
 * Returns the singular or plural form of a word based on the count.
 *
 * @param count The number to base the inflection on.
 * @param singular The singular form of the word.
 * @param plural The plural form of the word. Defaults to singular + "s".
 * @returns The appropriate singular or plural form based on the count.
 */
export function inflect(count: number, singular: string, plural = `${singular}s`): string {
	return count === 1 ? singular : plural;
}

/**
 * Writes a time out for plain text, where Discord's timestamps don't show.
 *
 * @param date The time.
 * @returns The time in UTC, such as "2026-11-28 09:12 UTC".
 */
export function formatUtcDate(date: Date): string {
	return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Introduces forwarded text where it's cached and shown. The message store service uses the same
 * label, so cached copies read the same whichever process wrote them.
 */
export const FORWARDED_LABEL = "[Forwarded message]";

/**
 * The parts of a message its text comes from. Discord keeps a forward's text in its snapshots
 * and leaves the message's own content empty.
 */
export interface MessageTextSource {
	/**
	 * The message's own text.
	 */
	readonly content?: string | null;

	/**
	 * The messages it forwards.
	 */
	readonly messageSnapshots?: readonly { readonly content?: string | null }[];
}

/**
 * The parts of a message its files come from.
 */
export interface MessageFileSource {
	/**
	 * The message's own files.
	 */
	readonly attachments: readonly { readonly url: string }[];

	/**
	 * The messages it forwards.
	 */
	readonly messageSnapshots?: readonly {
		readonly attachments: readonly { readonly url: string }[];
	}[];
}

/**
 * The parts of a message that say what it points at.
 */
export interface MessageReferenceSource {
	/**
	 * What the message replies to or forwards.
	 */
	readonly messageReference?: {
		readonly type?: MessageReferenceType;
		readonly messageId?: Snowflake | null;
	} | null;
}

/**
 * Gets a message's own text, followed by the text of anything it forwards.
 *
 * @param message The message.
 * @param isLabelled Whether forwarded text is introduced by {@link FORWARDED_LABEL}. Matching
 * leaves the label out, so a pattern never matches it.
 * @returns The text, or an empty string when there is none.
 */
export function getMessageText(message: MessageTextSource, isLabelled = true): string {
	const snapshots = message.messageSnapshots ?? [];
	const forwarded = snapshots
		.map(snapshot => snapshot.content)
		.filter(content => !!content)
		.map(content => (isLabelled ? `${FORWARDED_LABEL}\n${content}` : content));

	const separator = isLabelled ? "\n\n" : "\n";
	return [message.content, ...forwarded].filter(Boolean).join(separator);
}

/**
 * Gets the URLs of a message's files, followed by those of anything it forwards.
 *
 * @param message The message.
 * @returns The file URLs.
 */
export function getMessageAttachmentURLs(message: MessageFileSource): string[] {
	const sources = [message, ...(message.messageSnapshots ?? [])];
	return sources.flatMap(source => source.attachments.map(attachment => attachment.url));
}

/**
 * Gets the ID of the message this one replies to. A forward also points at a message, possibly
 * in another server, which it doesn't reply to.
 *
 * @param message The message.
 * @returns The replied-to message's ID, or null when it isn't a reply.
 */
export function getReplyReferenceId(message: MessageReferenceSource): Snowflake | null {
	const reference = message.messageReference;
	if (!reference || reference.type === MessageReferenceType.Forward) return null;

	return reference.messageId ?? null;
}

/**
 * Starts a non-overlapping interval job.
 *
 * The next execution is scheduled after the current callback settles. A failed execution is
 * reported and does not stop future executions.
 *
 * @param options The options for configuring the interval job.
 * @returns A handle that can stop the job.
 */
export function startIntervalJob({
	monitorSlug,
	interval,
	onTick
}: IntervalJobOptions): IntervalJob {
	let timer: NodeJS.Timeout | null = null;
	let stopped = false;
	let running: Promise<void> | null = null;

	const schedule = (): void => {
		timer = setTimeout(() => {
			running = run();
		}, interval);
		timer.unref();
	};

	// Only failures are logged: a job that runs every second would flood the logs otherwise.
	const run = async (): Promise<void> => {
		try {
			await onTick();
		} catch (error) {
			captureError(error, "An interval job failed.", {
				component: monitorSlug,
				interval
			});
		} finally {
			if (!stopped) schedule();
		}
	};

	schedule();
	log.info({ component: monitorSlug, interval }, "Interval job started.");

	return {
		stop: async () => {
			stopped = true;
			if (timer) clearTimeout(timer);

			await running;
		}
	};
}

/**
 * A running interval job.
 */
export interface IntervalJob {
	/**
	 * Stops future executions and waits for the current tick to settle.
	 */
	readonly stop: () => Promise<void>;
}

/**
 * Options for configuring an interval job.
 */
export interface IntervalJobOptions {
	/**
	 * A unique identifier used in job logs.
	 */
	readonly monitorSlug: string;
	/**
	 * The delay in milliseconds between completed executions.
	 */
	readonly interval: number;
	/**
	 * The work to perform on each tick.
	 */
	readonly onTick: () => void | Promise<void>;
}

/**
 * Causes a delay for a specified duration.
 *
 * @param duration The duration of the delay in milliseconds.
 * @returns A promise that resolves after the specified duration has elapsed.
 */
export function sleep(duration: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, duration));
}
