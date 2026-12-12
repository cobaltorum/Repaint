import { z } from "zod";

import type { Immutable } from "./Types.js";

/**
 * The most alt patterns a server can have.
 */
export const MAX_ALT_PATTERNS = 20;

/**
 * The most accounts one match can name.
 */
const MAX_NAMED_ACCOUNTS = 10;

/**
 * The most text a pattern reads of one message.
 */
const MAX_READ_TEXT = 8_000;

/**
 * A Discord ID.
 */
const ID = z.string().regex(/^\d{17,20}$/);

/**
 * A whole value that's one account: a mention or an ID.
 */
const WHOLE_ACCOUNT = /^(?:<@!?(\d{17,20})>|(\d{17,20}))$/;

/**
 * Accounts named anywhere in text: mentions and IDs.
 */
const ACCOUNTS_WITHIN = /<@!?(\d{17,20})>|\b(\d{17,20})\b/g;

/**
 * A pattern that reads messages naming two accounts, such as a verification bot saying one is an
 * alt of another, and keeps them as linked.
 */
export const AltPatternSchema = z.object({
	/** The pattern's ID, kept with the links it made. */
	id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),

	/** Its name, shown with each link. */
	name: z.string().trim().min(1).max(80),

	/** The regular expression. Groups named main and alt say which account is which. */
	pattern: z.string().min(1).max(1_024),

	/** Who sends the messages it reads: bots, webhooks, or moderators. */
	senders: z.array(ID).min(1, "Name who sends the messages it reads.").max(25),

	/** The only channel it reads, with its threads, or null for any. */
	channel_id: ID.nullable().default(null),

	/** Whether it runs. */
	enabled: z.boolean().default(true)
});

/**
 * A server's alt patterns.
 */
export const AltPatternListSchema = z
	.array(AltPatternSchema)
	.max(MAX_ALT_PATTERNS)
	.refine(
		patterns => new Set(patterns.map(pattern => pattern.id)).size === patterns.length,
		"Give every alt pattern its own ID."
	)
	.default([]);

/**
 * An alt pattern.
 */
export type AltPattern = Immutable<z.output<typeof AltPatternSchema>>;

/**
 * What a pattern matched, and what each of its groups did.
 */
export interface PatternFound {
	/** The matched text. */
	readonly value: string;

	/** Each group, in the order the pattern numbers them. */
	readonly groups: readonly { readonly name?: string; readonly value?: string }[];
}

/**
 * A message as alt patterns read it.
 */
export interface PatternMessage {
	/** Its text. */
	readonly content: string;

	/** Its embeds. */
	readonly embeds: readonly {
		readonly title?: string | null;
		readonly description?: string | null;
		readonly fields?: readonly { readonly name: string; readonly value: string }[] | null;
		readonly footer?: { readonly text: string } | null;
	}[];
}

/**
 * Finds the accounts a match names: the main and alt groups where both name one, or else every
 * account in the matched text other than the sender.
 *
 * @param found What the pattern matched.
 * @param senderId Who sent the message.
 * @returns The accounts, the main one first.
 */
export function namedAccounts(found: PatternFound, senderId: string): string[] {
	const group = (name: string, index: number): string | null =>
		readAccount(found.groups.find(entry => entry.name === name)?.value) ??
		readAccount(found.groups[index]?.value);
	const main = group("main", 0);
	const alt = group("alt", 1);

	if (main && alt && main !== alt) return [main, alt];

	const ids = [...found.value.matchAll(ACCOUNTS_WITHIN)]
		.map(match => match[1] ?? match[2] ?? "")
		.filter(id => id && id !== senderId);

	return [...new Set(ids)].slice(0, MAX_NAMED_ACCOUNTS);
}

/**
 * Pairs the first account with each other one.
 *
 * @param ids The accounts, the main one first.
 * @returns The pairs.
 */
export function accountPairs(ids: readonly string[]): [string, string][] {
	const [main, ...others] = ids;

	return main ? others.map(other => [main, other]) : [];
}

/**
 * Gathers the text a pattern reads of a message: its content and its embeds' words.
 *
 * @param message The message.
 * @returns The text.
 */
export function patternText(message: PatternMessage): string {
	return [
		message.content,
		...message.embeds.flatMap(embed => [
			embed.title,
			embed.description,
			...(embed.fields ?? []).map(field => `${field.name}: ${field.value}`),
			embed.footer?.text
		])
	]
		.filter(Boolean)
		.join("\n")
		.slice(0, MAX_READ_TEXT);
}

/**
 * Checks whether a pattern reads a message.
 *
 * @param pattern The pattern.
 * @param senderId Who sent the message.
 * @param channelIds The message's channel, then its parent.
 * @returns Whether it reads it.
 */
export function patternReads(
	pattern: Pick<AltPattern, "enabled" | "senders" | "channel_id">,
	senderId: string,
	channelIds: readonly string[]
): boolean {
	return (
		pattern.enabled &&
		pattern.senders.includes(senderId) &&
		(pattern.channel_id === null || channelIds.slice(0, 2).includes(pattern.channel_id))
	);
}

/**
 * Reads one account from a whole value.
 *
 * @param value The value.
 * @returns The account's ID, or null.
 */
function readAccount(value: string | undefined): string | null {
	const found = WHOLE_ACCOUNT.exec(value?.trim() ?? "");

	return found ? (found[1] ?? found[2] ?? null) : null;
}
