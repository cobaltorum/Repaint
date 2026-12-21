import { DashboardAccess, DashboardConfig } from "@repaint/config";
import { RpcError, RequestOutput, ResponseInput } from "@repaint/rpc";
import { PermissionFlagsBits } from "@discordjs/core";
import { Guild, Member, Role } from "@repaint/discord-core";
import { ResponseRenderResult } from "@repaint/responses";
import { z } from "zod";
import { DB } from "@repaint/database";
import {
	AGE_CONFIRMATION_WORDING,
	rpcRequestGuilds,
	rpcRequestGuildAccess,
	rpcRequestGuildState
} from "@repaint/dashboard-contracts";
import { Kysely } from "kysely";
import { GuildConfig } from "@config/GuildConfig.js";
import { gatewayRedis, client } from "@root/Runtime.js";
import { MigrationLock } from "@lib/MigrationLock.js";
import { isHiddenChannel } from "@lib/Utils.js";

export interface DashboardAccessRequest {
	/**
	 * The retained guild whose membership and permissions must be checked.
	 */
	guild: Guild;

	/**
	 * The authenticated dashboard user's Discord ID, supplied by the trusted backend.
	 */
	userId: string;

	/**
	 * The latest persisted user and role grants for this guild.
	 */
	config: DashboardConfig;

	/**
	 * Bypasses cached membership and roles before performing sensitive operations.
	 */
	fresh?: boolean;

	/**
	 * Skips selector checks when no explicit grant could apply to this user.
	 */
	grantsOnly?: boolean;
}

/**
 * Verified guild context supplied to operations after membership and permission checks.
 */
export interface DashboardContext {
	/**
	 * The retained guild verified as belonging to this worker.
	 */
	guild: Guild;

	/**
	 * The authenticated user whose access was checked before dispatch.
	 */
	actor: string;

	/**
	 * The validated guild configuration read when the request was authorized.
	 */
	config: GuildConfig;

	/**
	 * Access and access-management permissions resolved for the actor.
	 */
	access: DashboardAccess;

	/**
	 * Absolute request deadline in milliseconds, checked again before mutations.
	 */
	expiresAt: number;
}

/**
 * An expected failure whose message the dashboard shows as is.
 */
export class DashboardError extends RpcError {
	/**
	 * Marks an expected failure whose explanation is safe to return to the dashboard.
	 *
	 * @param message The user-facing explanation, without credentials or raw API payloads.
	 */
	public constructor(message: string) {
		super("REJECTED", message);
		this.name = "DashboardError";
	}
}

/**
 * What the dashboard says when a response holds nothing to read.
 */
const FALLBACK_TEXT = "That couldn't be done.";

/**
 * Takes Discord's markup out of a sentence, for the dashboard, which reads none of it. A mention
 * names nobody, since the dashboard can't tell who the viewer may know.
 *
 * @param text The sentence.
 * @returns The sentence in plain words.
 */
export function plainText(text: string): string {
	return text
		.replace(/<#\d+>/g, "a channel")
		.replace(/<@&\d+>/g, "a role")
		.replace(/<@!?\d+>/g, "that member")
		.replace(/<a?:\w+:\d+>/g, "")
		.replace(/<t:(\d+)(?::\w)?>/g, (_, seconds: string) =>
			new Date(Number(seconds) * 1_000).toUTCString()
		)
		.replace(/\*\*|__|~~|`/g, "")
		.replace(/[ \t]{2,}/g, " ")
		.trim();
}

/**
 * Gets what a rendered response says, as plain text: its content, or the first text of its embed
 * or card.
 *
 * @param response The rendered response.
 * @returns The text, or a short fallback when it holds none.
 */
export function plainResponse(response: ResponseRenderResult): string {
	if (response.status !== "ready") return FALLBACK_TEXT;

	const { content, embeds, components } = response.body;
	const embed = embeds?.[0];
	const said =
		content ||
		embed?.description ||
		embed?.fields?.[0]?.value ||
		embed?.title ||
		firstTextDisplay(components);

	return (said && plainText(said)) || FALLBACK_TEXT;
}

/**
 * Finds the first text block in a card's components.
 *
 * @param components The components.
 * @returns Its text, or undefined when there's none.
 */
function firstTextDisplay(components: unknown): string | undefined {
	if (!Array.isArray(components)) return undefined;

	for (const component of components) {
		if (typeof component !== "object" || component === null) continue;

		const fields = new Map(Object.entries(component));
		const content = fields.get("content");

		if (typeof content === "string" && content) return content;

		const nested = firstTextDisplay(fields.get("components"));

		if (nested) return nested;
	}

	return undefined;
}

/**
 * How long a note of what a viewer was shown counts, in milliseconds. After that, the text has to
 * be shown again before a case can be confirmed in full from the dashboard.
 */
export const SHOWN_TEXT_LIFETIME_MS = 30 * 60_000;

/**
 * What a note holds: signal IDs, never content.
 */
const SIGNAL_IDS = z.array(z.number().int().positive()).max(1_000);

/**
 * Notes which of a case's signals the bot sent a dashboard viewer the text of. Only the bot writes
 * it, so nothing the browser says counts as having been shown.
 *
 * @param guildId The server.
 * @param caseId The case.
 * @param viewerId The viewer.
 * @param signalIds The signals whose text was sent.
 * @returns A promise that resolves once it's noted.
 */
export async function recordShownText(
	guildId: string,
	caseId: number,
	viewerId: string,
	signalIds: readonly number[]
): Promise<void> {
	await gatewayRedis.set(
		shownTextKey(guildId, caseId, viewerId),
		JSON.stringify(signalIds),
		"PX",
		SHOWN_TEXT_LIFETIME_MS
	);
}

/**
 * Reads which of a case's signals a viewer was sent the text of.
 *
 * @param guildId The server.
 * @param caseId The case.
 * @param viewerId The viewer.
 * @returns The signals. A note that's missing, ran out, or can't be read counts as none.
 */
export async function readShownText(
	guildId: string,
	caseId: number,
	viewerId: string
): Promise<ReadonlySet<number>> {
	const stored = await gatewayRedis.get(shownTextKey(guildId, caseId, viewerId));

	if (!stored) return new Set();

	try {
		return new Set(SIGNAL_IDS.parse(JSON.parse(stored)));
	} catch {
		return new Set();
	}
}

/**
 * Names a viewer's note about a case.
 *
 * @param guildId The server.
 * @param caseId The case.
 * @param viewerId The viewer.
 * @returns The Redis key.
 */
function shownTextKey(guildId: string, caseId: number, viewerId: string): string {
	return `repaint:dashboard:shown:${guildId}:${caseId}:${viewerId}`;
}

/**
 * How a confirmation given on the dashboard is recorded.
 */
const DASHBOARD_METHOD = "dashboard";

/**
 * Gets when a viewer confirmed their age to the wording as it is now. Each confirmation is the
 * viewer's own, and counts in every server.
 *
 * @param database The database.
 * @param userId The viewer.
 * @returns The time, or null when they haven't, or confirmed wording that has since changed.
 */
export async function readAgeConfirmation(
	database: Kysely<DB>,
	userId: string
): Promise<Date | null> {
	const found = await database
		.selectFrom("AgeConfirmation")
		.select(["confirmed_at", "wording_version"])
		.where("user_id", "=", userId)
		.executeTakeFirst();

	return found?.wording_version === AGE_CONFIRMATION_WORDING.version ? found.confirmed_at : null;
}

/**
 * Records a viewer's own confirmation.
 *
 * @param database The database.
 * @param userId The viewer.
 * @param version The version of the wording they were shown.
 * @param now The current time.
 * @returns When it's recorded as given, or null when they were shown other wording, which records
 * nothing.
 */
export async function recordAgeConfirmation(
	database: Kysely<DB>,
	userId: string,
	version: number,
	now: Date
): Promise<Date | null> {
	if (version !== AGE_CONFIRMATION_WORDING.version) return null;

	const confirmation = { confirmed_at: now, method: DASHBOARD_METHOD, wording_version: version };

	await database
		.insertInto("AgeConfirmation")
		.values({ user_id: userId, ...confirmation })
		.onConflict(conflict => conflict.column("user_id").doUpdateSet(confirmation))
		.execute();

	return now;
}

/**
 * Removes a viewer's confirmation. No record of it is kept.
 *
 * @param database The database.
 * @param userId The viewer.
 * @returns A promise that resolves once it's removed.
 */
export async function withdrawAgeConfirmation(database: Kysely<DB>, userId: string): Promise<void> {
	await database.deleteFrom("AgeConfirmation").where("user_id", "=", userId).execute();
}

/**
 * Says which of the given guilds this worker has. The dashboard broadcasts this to every worker
 * to build the server selector.
 *
 * @param request The guilds to look for.
 * @returns The guilds this worker has, whether each is available, and whether it moved from v1.
 */
export function getGuilds(
	request: RequestOutput<typeof rpcRequestGuilds>
): ResponseInput<typeof rpcRequestGuilds> {
	return request.guildIds.flatMap(id => {
		const retained = client.state.guilds.peek(id);
		return retained
			? [{ id, available: !retained.unavailable, isFromV1: MigrationLock.isFromV1(id) }]
			: [];
	});
}

/**
 * Says whether the user may use the guild's dashboard and change its access grants. It's
 * registered to run even when access is denied, since the denial is the answer.
 *
 * @param context The guild and the user's access.
 * @returns The user's access.
 */
export function getGuildAccess(
	context: DashboardContext
): ResponseInput<typeof rpcRequestGuildAccess> {
	const { access, config, guild } = context;

	return {
		...access,
		lockedCommands: MigrationLock.commands(config)?.map(command => command.name) ?? null,
		developer: access.isDeveloper ? { name: guild.name, icon: guild.icon ?? null } : null
	};
}

/**
 * Finds which channels everyone can see, and where Repaint can delete messages, for settings that
 * warn about the channel picked.
 *
 * @param guildId The guild.
 * @returns The channels' IDs.
 */
function findChannelAccess(
	guildId: string
): Pick<ResponseInput<typeof rpcRequestGuildState>, "publicChannelIds" | "manageableChannelIds"> {
	const everyone = client.state.roles.get(guildId);
	const repaint = client.state.members.get(`${guildId}:${client.user.id}`);
	const channels = client.state
		.getGuildChannels(guildId)
		.filter(channel => channel.isGuildBased())
		.filter(channel => !channel.isThread() && !isHiddenChannel(channel));
	const listWhere = (target: Role | Member | undefined, permissions: bigint) =>
		target
			? channels
					.filter(channel => channel.permissionsFor(target).has(permissions))
					.map(channel => channel.id)
			: [];

	return {
		publicChannelIds: listWhere(everyone, PermissionFlagsBits.ViewChannel),
		manageableChannelIds: listWhere(
			repaint,
			PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ManageMessages
		)
	};
}

/**
 * Reads the guild's identity, channels and roles from the worker's cache.
 *
 * @param context The authorized guild.
 * @returns The guild's state.
 */
export function getGuildState({
	guild
}: DashboardContext): ResponseInput<typeof rpcRequestGuildState> {
	return {
		guild: {
			id: guild.id,
			name: guild.name,
			iconUrl: guild.icon
				? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png`
				: null,
			available: !guild.unavailable
		},
		// A channel Repaint can't view arrives named and set by placeholders. It stays listed, so
		// settings naming it still save, under a label that says what it is.
		channels: client.state.getGuildChannels(guild.id).map(channel =>
			isHiddenChannel(channel)
				? {
						...channel.toJSON(),
						name: `hidden from Repaint (…${channel.id.slice(-4)})`
					}
				: channel.toJSON()
		),
		...findChannelAccess(guild.id),
		roles: client.state.getGuildRoles(guild.id).map(role => role.toJSON()),
		updatedAt: new Date().toISOString()
	};
}
