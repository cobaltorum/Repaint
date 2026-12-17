import {
	type APIApplicationCommand,
	type APIGuildMember,
	type APIUser,
	type RESTAPIPartialCurrentUserGuild,
	type RESTGetAPIGuildApplicationCommandsPermissionsResult,
	Routes,
	type Snowflake
} from "@discordjs/core";
import { DiscordAPIError, type REST } from "@discordjs/rest";
import { type SavedCommand, commandsToSync } from "@repaint/config";
import { type DB, InfractionAction, InfractionFlag, nextId } from "@repaint/database";
import { type Kysely, sql } from "kysely";
import { convertConfig, convertPattern } from "./Convert.js";

/**
 * The parts of v1's database that move to Repaint.
 */
export interface RheniumDatabase {
	Guild: { id: string; config: unknown };
	Highlight: {
		user_id: string;
		guild_id: string;
		patterns: string[];
		user_blacklist: string[];
	};
	HighlightChannelScoping: {
		user_id: string;
		guild_id: string;
		channel_id: string;
		type: number;
	};
	QuickMute: {
		user_id: string;
		guild_id: string;
		reaction: string;
		duration: string;
		reason: string;
		purge_amount: number;
	};
	QuickPurge: { user_id: string; guild_id: string; reaction: string; purge_amount: number };
	TemporaryBan: { guild_id: string; target_id: string; expires_at: Date };
}

/**
 * What the migrator works with.
 */
export interface ImportOptions {
	/** v1's database, which is only read. */
	readonly source: Kysely<RheniumDatabase>;
	/** Repaint's database. */
	readonly target: Kysely<DB>;
	/** Discord, as v1's application. */
	readonly rest: Pick<REST, "get">;
	/** Whether to save anything, rather than only report. */
	readonly shouldWrite: boolean;
	/** Prints one line of the report. */
	readonly print: (line: string) => void;
}

/**
 * Who and what every server's import needs.
 */
interface Application {
	readonly id: Snowflake;
	readonly botId: Snowflake;
	/** v1's command names, by ID. */
	readonly commandNames: ReadonlyMap<Snowflake, string>;
}

/**
 * The most servers Discord lists at once.
 */
const GUILD_PAGE = 200;

/**
 * Moves every server v1 is in to Repaint, one after another. Servers already moved are skipped, so
 * it can run again after a failure.
 *
 * @param options What to read from and write to.
 * @returns How many servers couldn't be moved.
 * @throws When v1's commands aren't registered, since their permissions are gone with them.
 */
export async function importServers(options: ImportOptions): Promise<number> {
	const { rest, target, shouldWrite, print } = options;
	const bot = (await rest.get(Routes.user())) as APIUser;
	const { id } = (await rest.get(Routes.currentApplication())) as { id: Snowflake };
	const commands = (await rest.get(Routes.applicationCommands(id))) as APIApplicationCommand[];

	if (!commands.some(command => command.name === "config"))
		throw new Error(
			"v1's commands aren't registered on this application, so there are no permissions to save. Check BOT_TOKEN, and that Repaint hasn't started with it."
		);

	const application: Application = {
		id,
		botId: bot.id,
		commandNames: new Map(commands.map(command => [command.id, command.name]))
	};
	const moved = new Set(
		(await target.selectFrom("ServerMigration").select("guild_id").execute()).map(
			row => row.guild_id
		)
	);
	const guilds = await listGuilds(rest);
	const total = { moved: 0, locked: 0, skipped: 0, failed: 0 };

	print(`${guilds.length} servers.${shouldWrite ? "" : " Dry run: nothing is saved."}`);

	for (const guild of guilds) {
		if (moved.has(guild.id)) {
			total.skipped++;
			continue;
		}

		try {
			const isLocked = await importServer(options, application, guild.id);

			total.moved++;
			if (isLocked) total.locked++;
		} catch (error) {
			total.failed++;
			print(
				`${guild.id}: FAILED. ${error instanceof Error ? error.message : "Unknown error."}`
			);
		}
	}

	print(
		`${total.moved} moved, ${total.locked} of them locked. ${total.skipped} moved before. ${total.failed} failed.`
	);

	return total.failed;
}

/**
 * Moves one server, all of it or nothing.
 *
 * @param options What to read from and write to.
 * @param application v1's application.
 * @param guildId The server.
 * @returns Whether it starts locked.
 */
async function importServer(
	options: ImportOptions,
	application: Application,
	guildId: Snowflake
): Promise<boolean> {
	const { source, target, rest, shouldWrite, print } = options;
	const overrides = (await rest.get(
		Routes.guildApplicationCommandsPermissions(application.id, guildId)
	)) as RESTGetAPIGuildApplicationCommandsPermissionsResult;
	// The entry under the application's own ID is for the whole app.
	const saved: SavedCommand[] = overrides.map(entry => ({
		name: application.commandNames.get(entry.id) ?? null,
		permissions: entry.permissions
	}));

	const [stored, highlights, scopes, mutes, purges, bans, existing] = await Promise.all([
		source.selectFrom("Guild").select("config").where("id", "=", guildId).executeTakeFirst(),
		source.selectFrom("Highlight").selectAll().where("guild_id", "=", guildId).execute(),
		source
			.selectFrom("HighlightChannelScoping")
			.selectAll()
			.where("guild_id", "=", guildId)
			.execute(),
		source.selectFrom("QuickMute").selectAll().where("guild_id", "=", guildId).execute(),
		source.selectFrom("QuickPurge").selectAll().where("guild_id", "=", guildId).execute(),
		source
			.selectFrom("TemporaryBan")
			// v1's column has no time zone, so this machine's would be assumed.
			.select(["target_id", sql<Date>`expires_at AT TIME ZONE 'UTC'`.as("expires_at")])
			.where("guild_id", "=", guildId)
			.execute(),
		target.selectFrom("Config").select("id").where("id", "=", guildId).executeTakeFirst()
	]);

	const { config, highlightRoles, notes } = convertConfig(stored?.config);
	const isLocked = commandsToSync(saved, config).length > 0;
	const now = new Date();
	const running = bans.filter(ban => ban.expires_at > now);
	const subscribers = new Set<Snowflake>();

	for (const highlight of highlights)
		if (await hasAnyRole(rest, guildId, highlight.user_id, highlightRoles))
			subscribers.add(highlight.user_id);

	let dropped = 0;
	const keptHighlights = highlights
		.filter(highlight => subscribers.has(highlight.user_id))
		.map(highlight => {
			const patterns = highlight.patterns
				.map(convertPattern)
				.filter(pattern => pattern !== null);

			dropped += highlight.patterns.length - patterns.length;

			return { ...highlight, patterns: [...new Set(patterns)] };
		});

	print(
		`${guildId}: ${isLocked ? "locked" : "open"}, ${keptHighlights.length} highlights, ${mutes.length} quick mutes, ${purges.length} quick purges, ${running.length} temporary bans.`
	);

	for (const note of [
		...notes,
		existing && stored && "Its settings in Repaint are replaced by v1's.",
		highlights.length > keptHighlights.length &&
			`${highlights.length - keptHighlights.length} members' highlights are left out: they have no role that v1 sent highlights to.`,
		dropped > 0 && `${dropped} highlight patterns are left out: Repaint can't read them.`,
		bans.length > running.length &&
			`${bans.length - running.length} temporary bans ended, but v1 never lifted them. They stay banned.`
	])
		if (note) print(`  - ${note}`);

	if (!shouldWrite) return isLocked;

	await target.transaction().execute(async transaction => {
		// A server v1 has no settings for keeps those it has in Repaint.
		if (stored || !existing)
			await transaction
				.insertInto("Config")
				.values({ id: guildId, data: config })
				.onConflict(conflict => conflict.column("id").doUpdateSet({ data: config }))
				.execute();

		if (keptHighlights.length)
			await transaction
				.insertInto("Highlight")
				.values(keptHighlights)
				.onConflict(conflict => conflict.columns(["user_id", "guild_id"]).doNothing())
				.execute();

		const keptScopes = scopes.filter(scope => subscribers.has(scope.user_id));

		if (keptScopes.length)
			await transaction
				.insertInto("HighlightChannelScope")
				.values(keptScopes)
				.onConflict(conflict =>
					conflict.columns(["user_id", "guild_id", "channel_id"]).doNothing()
				)
				.execute();

		if (mutes.length)
			await transaction
				.insertInto("QuickMute")
				.values(
					mutes.map(({ duration, ...mute }) => ({ ...mute, duration_ms: duration }))
				)
				.onConflict(conflict =>
					conflict.columns(["user_id", "guild_id", "reaction"]).doNothing()
				)
				.execute();

		if (purges.length)
			await transaction
				.insertInto("QuickPurge")
				.values(purges)
				.onConflict(conflict =>
					conflict.columns(["user_id", "guild_id", "reaction"]).doNothing()
				)
				.execute();

		for (const ban of running) {
			const infractionId = await nextId(transaction, guildId, "Infraction");

			await transaction
				.insertInto("Infraction")
				.values({
					id: infractionId,
					guild_id: guildId,
					target_id: ban.target_id,
					executor_id: application.botId,
					action: InfractionAction.Ban,
					flag: InfractionFlag.Automatic,
					reason: "Temporary ban moved from v1.",
					expires_at: ban.expires_at
				})
				.execute();
			await transaction
				.insertInto("InfractionRemovalJob")
				.values({
					id: await nextId(transaction, guildId, "InfractionRemovalJob"),
					guild_id: guildId,
					target_id: ban.target_id,
					expires_at: ban.expires_at,
					infraction_id: infractionId,
					infraction_action: InfractionAction.Ban
				})
				.execute();
		}

		await transaction
			.insertInto("ServerMigration")
			.values({ guild_id: guildId, permissions: saved, locked: isLocked })
			.execute();
	});

	return isLocked;
}

/**
 * Lists every server the bot is in.
 */
async function listGuilds(rest: ImportOptions["rest"]): Promise<RESTAPIPartialCurrentUserGuild[]> {
	const guilds: RESTAPIPartialCurrentUserGuild[] = [];

	for (;;) {
		const query = new URLSearchParams({ limit: String(GUILD_PAGE) });
		const last = guilds.at(-1);
		if (last) query.set("after", last.id);

		const page = (await rest.get(Routes.userGuilds(), {
			query
		})) as RESTAPIPartialCurrentUserGuild[];

		guilds.push(...page);
		if (page.length < GUILD_PAGE) return guilds;
	}
}

/**
 * Checks whether someone is in a server with one of some roles.
 */
async function hasAnyRole(
	rest: ImportOptions["rest"],
	guildId: Snowflake,
	userId: Snowflake,
	roles: readonly Snowflake[]
): Promise<boolean> {
	if (!roles.length) return false;

	try {
		const member = (await rest.get(Routes.guildMember(guildId, userId))) as APIGuildMember;

		return member.roles.some(role => roles.includes(role));
	} catch (error) {
		if (error instanceof DiscordAPIError && error.status === 404) return false;
		throw error;
	}
}
