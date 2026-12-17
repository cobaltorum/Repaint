import { Snowflake } from "@discordjs/core";
import { FREE_TIER, TierId, parseTier, tierName } from "@repaint/config";
import { TierGrant, TierGrantSource, TierKey, parseRecordId } from "@repaint/database";
import { parseDuration } from "@repaint/utils";
import { GuildMessage } from "@repaint/discord-core";
import { client } from "@root/Runtime.js";
import { Args } from "@handlers/Arguments.js";
import { Command, CommandResponse } from "@handlers/Commands.js";
import { TierManager } from "@lib/Tiers.js";

/**
 * The most times one key can be redeemed.
 */
const MAX_KEY_REDEMPTIONS = 1_000;

/**
 * The usage shown when a subcommand isn't recognized.
 */
const USAGE = [
	"**Premium**",
	"`premium key create <tier> [duration|permanent] [uses] [note...]`: DMs you a new key.",
	"`premium key info <key>`: shows what a key grants and how often it was used.",
	"`premium key revoke <key>`: stops a key from being redeemed.",
	"`premium tier [guild_id]`: shows a server's tier and its grants. Defaults to this server.",
	"`premium tier set <guild_id> <tier> [duration|permanent] [note...]`: sets a server's tier, replacing its grants.",
	"`premium tier revoke <grant_id> [guild_id]`: revokes a grant. Defaults to this server."
].join("\n");

/**
 * Creates tier keys and manages server tiers. Developers only.
 */
export default class Premium extends Command {
	public constructor() {
		super({
			name: "premium",
			description: "Create tier keys and manage server tiers.",
			examples: ["key create go 30d", "tier", "tier set 123456789012345678 go permanent"],
			isDeveloper: true
		});
	}

	/**
	 * Runs a key or tier subcommand.
	 *
	 * @param message The message that ran the command.
	 * @param args The subcommand and its arguments.
	 * @returns The reply.
	 */
	public async executeMessage(message: GuildMessage, args: Args): Promise<CommandResponse> {
		const words = (args.restString() ?? "").split(/\s+/).filter(Boolean);
		const [group, action, ...rest] = words.map((word, index) =>
			index < 2 ? word.toLowerCase() : word
		);

		if (group === "key" && action === "create")
			return Premium._reply(await Premium._createKey(message, rest));
		if (group === "key" && action === "info")
			return Premium._reply(await Premium._keyInfo(message, rest));
		if (group === "key" && action === "revoke")
			return Premium._reply(await Premium._revokeKey(message, rest));
		if (group === "tier" && action === "set")
			return Premium._reply(await Premium._setTier(message, rest));
		if (group === "tier" && action === "revoke")
			return Premium._reply(await Premium._revokeGrant(message, rest));
		if (group === "tier" && (action === undefined || /^\d{17,20}$/.test(action)))
			return Premium._reply(await Premium._showTier(action ?? message.guildId));

		return Premium._reply(USAGE);
	}

	/**
	 * Creates a key and sends it to the developer in a DM, so it never appears in a channel.
	 *
	 * @param message The message.
	 * @param args The tier, optional duration, optional redemption count, and optional note.
	 * @returns The reply.
	 */
	private static async _createKey(message: GuildMessage, args: string[]): Promise<string> {
		const [tierArg, ...rest] = args;
		const tier = tierArg ? parseTier(tierArg) : null;

		if (tier === null) return "Give a tier, such as `palette` or `1`.";

		const duration = Premium._takeDuration(rest);
		if (duration === undefined)
			return "That duration isn't valid. Use something like `30d`, or `permanent`.";

		let uses = 1;

		if (rest[0] && /^\d+$/.test(rest[0])) {
			uses = Number(rest.shift());

			if (uses < 1 || uses > MAX_KEY_REDEMPTIONS)
				return `Uses must be between 1 and ${MAX_KEY_REDEMPTIONS}.`;
		}

		const note = rest.join(" ").trim() || null;
		const { code, key } = await TierManager.createKey({
			tier,
			durationMs: duration,
			maxRedemptions: uses,
			createdBy: message.author.id,
			note
		});

		const isSent = await client
			.createDMMessage(message.author.id, {
				content: `${code}\n${Premium._describeKey(key)}`,
				allowed_mentions: { parse: [] }
			})
			.then(() => true)
			.catch(() => false);

		if (!isSent) {
			await TierManager.revokeKey(code);
			return "I couldn't DM you, so I revoked the key. Open your DMs and try again.";
		}

		return `Sent you the key in DMs. ${Premium._describeKey(key)}`;
	}

	/**
	 * Shows what a key grants and how often it was used.
	 *
	 * @param message The message, deleted since it contains the key.
	 * @param args The key.
	 * @returns The reply.
	 */
	private static async _keyInfo(message: GuildMessage, args: string[]): Promise<string> {
		await Premium._deleteMessage(message);

		const key = args[0] ? await TierManager.findKey(args.join("")) : null;
		if (!key) return "No key matches that.";

		const status = key.revoked_at
			? "Revoked"
			: TierManager.isRedeemable(key)
				? "Redeemable"
				: "Used up or past its redemption date";

		return `${Premium._describeKey(key)}\nStatus: ${status}. Redeemed ${key.redemption_count}/${key.max_redemptions} times. ID \`${key.id}\`.`;
	}

	/**
	 * Revokes a key.
	 *
	 * @param message The message, deleted since it contains the key.
	 * @param args The key.
	 * @returns The reply.
	 */
	private static async _revokeKey(message: GuildMessage, args: string[]): Promise<string> {
		await Premium._deleteMessage(message);

		const key = args[0] ? await TierManager.revokeKey(args.join("")) : null;

		return key
			? `Revoked the key \`${key.id}\`. Grants already made from it stay.`
			: "No unrevoked key matches that.";
	}

	/**
	 * Shows a server's tier and its active grants.
	 *
	 * @param guildId The server.
	 * @returns The reply.
	 */
	private static async _showTier(guildId: Snowflake): Promise<string> {
		const [state, grants] = await Promise.all([
			TierManager.getState(guildId),
			TierManager.getActiveGrants(guildId)
		]);
		const lines = [`Server \`${guildId}\` is on **${tierName(state.tier)}**.`];

		if (!grants.length) lines.push("It has no active grants.");
		for (const grant of grants) lines.push(Premium._describeGrant(grant));

		return lines.join("\n");
	}

	/**
	 * Sets a server's tier: its other active grants are revoked, then the new tier is granted.
	 * Setting the free tier just revokes them, since the free tier needs no grant.
	 *
	 * @param message The message.
	 * @param args The server, tier, optional duration, and optional note.
	 * @returns The reply.
	 */
	private static async _setTier(message: GuildMessage, args: string[]): Promise<string> {
		const [guildId, tierArg, ...rest] = args;

		if (!guildId || !/^\d{17,20}$/.test(guildId)) return "Give the server's ID.";

		const tier: TierId | null = tierArg ? parseTier(tierArg) : null;
		if (tier === null) return "Give a tier, such as `palette` or `1`.";

		const duration = Premium._takeDuration(rest);
		if (duration === undefined)
			return "That duration isn't valid. Use something like `30d`, or `permanent`.";

		const revoked = await TierManager.revokeActiveGrants(guildId);
		const replaced = revoked.length
			? ` Revoked ${revoked.length} earlier ${revoked.length === 1 ? "grant" : "grants"}.`
			: "";

		if (tier === FREE_TIER)
			return `Server \`${guildId}\` is now on **${tierName(tier)}**.${replaced}`;

		const grant = await TierManager.grant({
			guildId,
			tier,
			source: TierGrantSource.Manual,
			grantedBy: message.author.id,
			expiresAt: duration === null ? null : new Date(Date.now() + duration),
			note: rest.join(" ").trim() || null
		});

		return `Server \`${guildId}\` is now on **${tierName(tier)}**.${replaced}\n${Premium._describeGrant(grant)}`;
	}

	/**
	 * Revokes a grant.
	 *
	 * @param message The message.
	 * @param args The grant's ID, and optionally its server.
	 * @returns The reply.
	 */
	private static async _revokeGrant(message: GuildMessage, args: string[]): Promise<string> {
		const grantId = parseRecordId(args[0]);
		const guildId = args[1] ?? message.guildId;

		if (!/^\d{17,20}$/.test(guildId)) return "That server ID isn't valid.";

		const grant = grantId === null ? null : await TierManager.revokeGrant(guildId, grantId);

		return grant
			? `Revoked the grant on server \`${grant.guild_id}\`.`
			: "That server has no active grant with that ID.";
	}

	/**
	 * Reads an optional duration from the start of the arguments, removing it when present.
	 *
	 * @param args The remaining arguments.
	 * @returns The duration in milliseconds, null for permanent, or undefined when it isn't valid.
	 */
	private static _takeDuration(args: string[]): number | null | undefined {
		const first = args[0]?.toLowerCase();

		if (!first || /^\d+$/.test(first)) return null;
		if (first === "permanent") {
			args.shift();
			return null;
		}

		const duration = parseDuration(first);
		if (duration === null) return /^\d/.test(first) ? undefined : null;

		args.shift();
		return duration > 0 ? duration : undefined;
	}

	/**
	 * Describes what a key grants.
	 *
	 * @param key The key.
	 * @returns The description, such as "Grants Palette for 30 days. 1 use."
	 */
	private static _describeKey(key: TierKey): string {
		const duration =
			key.grant_duration_ms === null
				? "permanently"
				: `for ${Premium._formatDays(Number(key.grant_duration_ms))}`;
		const note = key.note ? ` Note: ${key.note}` : "";

		return `Grants **${tierName(key.tier as TierId)}** ${duration}. ${key.max_redemptions} ${key.max_redemptions === 1 ? "use" : "uses"}.${note}`;
	}

	/**
	 * Describes a grant.
	 *
	 * @param grant The grant.
	 * @returns The description.
	 */
	private static _describeGrant(grant: TierGrant): string {
		const expiry = grant.expires_at
			? `until <t:${Math.floor(grant.expires_at.getTime() / 1_000)}:f>`
			: "permanently";
		const source = grant.source === TierGrantSource.Key ? "key" : "manual";
		const note = grant.note ? `, note: ${grant.note}` : "";

		return `- **${tierName(grant.tier as TierId)}** ${expiry} (${source}, by <@${grant.granted_by}>${note}) ID \`${grant.id}\``;
	}

	/**
	 * Formats a duration as days, or hours when it's shorter than a day.
	 *
	 * @param durationMs The duration.
	 * @returns The formatted duration.
	 */
	private static _formatDays(durationMs: number): string {
		const days = durationMs / 86_400_000;

		if (days >= 1) return `${Math.round(days * 10) / 10} ${days === 1 ? "day" : "days"}`;

		const hours = Math.max(1, Math.round(durationMs / 3_600_000));
		return `${hours} ${hours === 1 ? "hour" : "hours"}`;
	}

	/**
	 * Wraps text as a plain reply that pings no one.
	 *
	 * @param content The reply.
	 * @returns The response.
	 */
	private static _reply(content: string): CommandResponse {
		return {
			status: "ready",
			type: "normal",
			body: { content, allowed_mentions: { parse: [] } }
		};
	}

	/**
	 * Deletes a message that contains a key, so the key doesn't stay in the channel.
	 *
	 * @param message The message.
	 * @returns A promise that resolves once it's deleted or failed.
	 */
	private static async _deleteMessage(message: GuildMessage): Promise<void> {
		await client.deleteChannelMessage(message.channelId, message.id).catch(() => null);
	}
}
