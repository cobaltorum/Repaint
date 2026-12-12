import {
	AltPattern,
	SignalInput,
	accountPairs,
	hearsRiskCheck,
	namedAccounts,
	patternReads,
	patternText,
	riskKey,
	riskKind
} from "@repaint/config";
import { DetectionSubjectType, SignalSource } from "@repaint/database";
import { CompiledRegex, compileRegex } from "@repaint/utils";
import { GuildMessage, Member } from "@repaint/discord-core";
import { isDiscordNotFoundError, captureError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { messageScope } from "@lib/detection/managers/ContentAnalysisManager.js";
import { canReviewCases } from "@lib/detection/managers/Discord.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { AltLinkStore, otherAccount } from "@lib/detection/AltLinks.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";

/**
 * How long whether an account is banned is held, in milliseconds.
 */
const BAN_HELD_MS = 60_000;

/**
 * The most answers about bans held.
 */
const MAX_HELD_BANS = 10_000;

/**
 * Each saved pattern, compiled once, or null where it can't be.
 */
const COMPILED = new WeakMap<AltPattern, CompiledRegex | null>();

/**
 * Whether accounts are banned, held a little while, by server and account.
 */
const BANS = new Map<string, { readonly answer: Promise<boolean>; readonly until: number }>();

/**
 * Links the accounts that servers' alt patterns name, and tells of a member linked to a banned
 * account as a risk signal, where a flow listens for one.
 */
export class AltLinkManager {
	/**
	 * The links, created when first used.
	 */
	private static _store: AltLinkStore | null = null;

	/**
	 * Gets the links.
	 *
	 * @returns The store.
	 */
	public static get store(): AltLinkStore {
		AltLinkManager._store ??= new AltLinkStore(DetectionManager.dependencies);

		return AltLinkManager._store;
	}

	/**
	 * Runs a server's alt patterns over a message from one of their senders. A person's messages
	 * count only while they can review cases.
	 *
	 * @param message The message.
	 */
	public static messageSent(message: GuildMessage): void {
		const senderId = message.webhookId ?? message.author.id;

		AltLinkManager._run(message.guildId, "Run alt patterns over a message.", async config => {
			const { channelIds } = messageScope(message);
			const reading = config.data.detection.alt_patterns.filter(pattern =>
				patternReads(pattern, senderId, channelIds)
			);

			if (!reading.length) return;
			if (
				!message.webhookId &&
				!message.author.bot &&
				!(message.member && canReviewCases(message.member, config))
			)
				return;

			const text = patternText(message);

			for (const pattern of reading) {
				const found = compiled(pattern)?.captures(text);

				if (!found) continue;

				await AltLinkManager._link(
					config,
					pattern,
					message,
					namedAccounts(found, senderId)
				);
				return;
			}
		});
	}

	/**
	 * Tells of a joiner linked to a banned account.
	 *
	 * @param member The joiner.
	 */
	public static memberJoined(member: Member): void {
		AltLinkManager._run(member.guildId, "Check a joiner's linked accounts.", async config => {
			if (!AltLinkManager._hears(config)) return;

			for (const link of await AltLinkManager.store.of(config.id, member.id)) {
				const other = otherAccount(link, member.id);

				if (await isBanned(config.id, other)) {
					await AltLinkManager._tell(config, member.id, other);
					return;
				}
			}
		});
	}

	/**
	 * Notes a lifted ban.
	 *
	 * @param guildId The server.
	 * @param userId The account.
	 */
	public static memberUnbanned(guildId: string, userId: string): void {
		void holdBan(`${guildId}:${userId}`, Promise.resolve(false));
	}

	/**
	 * Notes a ban, and tells of the members linked to the banned account.
	 *
	 * @param guildId The server.
	 * @param userId The banned account.
	 */
	public static memberBanned(guildId: string, userId: string): void {
		void holdBan(`${guildId}:${userId}`, Promise.resolve(true));

		AltLinkManager._run(guildId, "Check a banned account's links.", async config => {
			if (!AltLinkManager._hears(config)) return;

			for (const link of await AltLinkManager.store.of(config.id, userId)) {
				const other = otherAccount(link, userId);

				if (await isMember(config.id, other))
					await AltLinkManager._tell(config, other, userId);
			}
		});
	}

	/**
	 * Keeps the accounts a match named as linked, and tells of a new link to a banned account.
	 *
	 * @param config The server's configuration.
	 * @param pattern The pattern that matched.
	 * @param message The message it read.
	 * @param ids The accounts it named, the main one first.
	 */
	private static async _link(
		config: GuildConfig,
		pattern: AltPattern,
		message: GuildMessage,
		ids: readonly string[]
	): Promise<void> {
		if (ids.length < 2) return;

		// Both accounts must be ones Discord knows.
		const known = (
			await Promise.all(ids.map(async id => ((await isUser(id)) ? id : null)))
		).filter(id => id !== null);

		if (known.length < 2 || known[0] !== ids[0]) return;

		for (const pair of accountPairs(known)) {
			const outcome = await AltLinkManager.store.add(DetectionManager.context(config), {
				accounts: pair,
				patternId: pattern.id,
				patternName: pattern.name,
				channelId: message.channelId,
				messageId: message.id
			});

			if (outcome === "limit" || outcome === "storage") {
				BotErrorManager.record({
					code: "detection_account_links",
					guildId: config.id,
					operation: "Keep two accounts as linked."
				});
				return;
			}

			if (outcome === "linked" && AltLinkManager._hears(config))
				await AltLinkManager._tellPair(config, pair);
		}
	}

	/**
	 * Tells of either account of a new link being a member linked to a banned one.
	 *
	 * @param config The server's configuration.
	 * @param pair The two accounts.
	 */
	private static async _tellPair(
		config: GuildConfig,
		[first, second]: readonly [string, string]
	): Promise<void> {
		for (const [one, other] of [
			[first, second],
			[second, first]
		] as const)
			if ((await isBanned(config.id, other)) && (await isMember(config.id, one)))
				await AltLinkManager._tell(config, one, other);
	}

	/**
	 * Checks whether a flow hears of links to banned accounts.
	 *
	 * @param config The server's configuration.
	 * @returns Whether one does.
	 */
	private static _hears(config: GuildConfig): boolean {
		return hearsRiskCheck(
			config.data.detection,
			"linked_banned",
			config.limit("detection_flows")
		);
	}

	/**
	 * Sends the risk signal of a member linked to a banned account.
	 *
	 * @param config The server's configuration.
	 * @param memberId The member.
	 * @param bannedId The banned account.
	 * @returns A promise that resolves once it's sent.
	 */
	private static async _tell(
		config: GuildConfig,
		memberId: string,
		bannedId: string
	): Promise<void> {
		const signal: SignalInput = {
			kind: riskKind("linked_banned"),
			subject: { type: DetectionSubjectType.Member, id: memberId },
			confidence: 1,
			evidence: {},
			related: [{ type: DetectionSubjectType.Member, id: bannedId }],
			idempotencyKey: riskKey(
				"linked_banned",
				memberId,
				new Date(),
				config.data.detection.risk_analysis.cooldown_minutes
			)
		};

		await DetectionManager.submit(
			config.id,
			{ source: SignalSource.Risk },
			{ signals: [signal] }
		);
	}

	/**
	 * Runs work in the background for a server with AI Auto Moderation on.
	 *
	 * @param guildId The server.
	 * @param doing What's being done, for a report of a failure.
	 * @param work The work.
	 */
	private static _run(
		guildId: string,
		doing: string,
		work: (config: GuildConfig) => Promise<void>
	): void {
		void (async () => {
			const config = await ConfigManager.getGuildConfig(guildId);

			if (config.data.detection.enabled) await work(config);
		})().catch((error: unknown) => {
			captureError(error, doing, { guildId });
		});
	}
}

/**
 * Checks whether an account is banned from a server, holding the answer a minute.
 *
 * @param guildId The server.
 * @param userId The account.
 * @returns Whether it's banned.
 */
export function isBanned(guildId: string, userId: string): Promise<boolean> {
	const key = `${guildId}:${userId}`;
	const held = BANS.get(key);

	if (held && held.until > Date.now()) return held.answer;

	return holdBan(
		key,
		client.fetchGuildBan(guildId, userId).then(
			() => true,
			(error: unknown) => {
				if (isDiscordNotFoundError(error)) return false;

				BANS.delete(key);
				throw error;
			}
		)
	);
}

/**
 * Holds whether an account is banned.
 *
 * @param key The server and account.
 * @param answer Whether it's banned.
 * @returns The answer.
 */
function holdBan(key: string, answer: Promise<boolean>): Promise<boolean> {
	BANS.delete(key);
	BANS.set(key, { answer, until: Date.now() + BAN_HELD_MS });

	const oldest = BANS.keys().next();

	if (BANS.size > MAX_HELD_BANS && !oldest.done) BANS.delete(oldest.value);

	return answer;
}

/**
 * Checks whether an account is a member of a server.
 *
 * @param guildId The server.
 * @param userId The account.
 * @returns Whether it is.
 */
function isMember(guildId: string, userId: string): Promise<boolean> {
	return client.fetchGuildMember(guildId, userId).then(
		() => true,
		(error: unknown) => {
			if (isDiscordNotFoundError(error)) return false;

			throw error;
		}
	);
}

/**
 * Checks whether Discord knows an account.
 *
 * @param userId The account.
 * @returns Whether it does.
 */
function isUser(userId: string): Promise<boolean> {
	return client.fetchUser(userId).then(
		() => true,
		(error: unknown) => {
			if (isDiscordNotFoundError(error)) return false;

			throw error;
		}
	);
}

/**
 * Compiles a saved pattern once.
 *
 * @param pattern The pattern.
 * @returns The compiled pattern, or null for one saved before saving refused it.
 */
function compiled(pattern: AltPattern): CompiledRegex | null {
	const known = COMPILED.get(pattern);

	if (known !== undefined) return known;

	let found: CompiledRegex | null;

	try {
		found = compileRegex(pattern.pattern);
	} catch {
		found = null;
	}

	COMPILED.set(pattern, found);

	return found;
}
