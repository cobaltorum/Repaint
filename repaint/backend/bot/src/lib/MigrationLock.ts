import {
	ApplicationCommandPermissionType,
	ButtonStyle,
	ComponentType,
	MessageFlags,
	PermissionFlagsBits,
	Snowflake
} from "@discordjs/core";
import { SavedCommand, SavedOverride, commandsToSync } from "@repaint/config";
import { rpcRequestSavedPermissions } from "@repaint/dashboard-contracts";
import { ClientEvents, Events, Interaction } from "@repaint/discord-core";
import { ResponseInput } from "@repaint/rpc";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { GuildCommandManager } from "@handlers/Registration.js";
import { DashboardContext, DashboardError } from "@lib/Dashboard.js";
import { isDiscordNotFoundError } from "@lib/Utils.js";
import { client, database, log } from "@root/Runtime.js";

/**
 * Where a server's permissions are synced. Only servers from v1 are ever locked, and those are all
 * on this dashboard.
 */
const DASHBOARD_ORIGIN = "https://dashboard.paint.blue";

/**
 * The events a locked server still gets: those its commands and their permissions are set up from,
 * and interactions, which are refused.
 */
const ALLOWED_EVENTS: ReadonlySet<string> = new Set<keyof ClientEvents>([
	Events.GuildCreate,
	Events.ApplicationCommandPermissionsUpdate,
	Events.InteractionCreate
]);

/**
 * Keeps Repaint from doing anything in servers whose v1 command permissions aren't set again yet.
 * Without them, commands a server had limited to some members would be open to others.
 */
export class MigrationLock {
	/** The permissions each locked server had in v1. */
	private static readonly _saved = new Map<Snowflake, readonly SavedCommand[]>();

	/**
	 * Loads the locked servers. Called before any event arrives.
	 */
	public static async load(): Promise<void> {
		const rows = await database
			.selectFrom("ServerMigration")
			.select(["guild_id", "permissions"])
			.where("locked", "=", true)
			.execute();

		this._saved.clear();
		for (const row of rows) this._saved.set(row.guild_id, row.permissions as SavedCommand[]);

		log.info({ component: "migration", count: rows.length }, "Loaded the locked servers.");
	}

	/**
	 * Checks whether Repaint must do nothing in a server.
	 *
	 * @param guildId The server.
	 * @returns Whether it's locked.
	 */
	public static isLocked(guildId: Snowflake): boolean {
		return this._saved.has(guildId);
	}

	/**
	 * Checks whether an event comes from a locked server and must be ignored.
	 *
	 * @param event The event.
	 * @param args What it was emitted with. Some events name their server in an ID of its own.
	 * @returns Whether to ignore it.
	 */
	public static ignores(event: string, args: readonly unknown[]): boolean {
		if (!this._saved.size || ALLOWED_EVENTS.has(event)) return false;

		return args.some(arg => {
			const id =
				typeof arg === "object" && arg !== null && "guildId" in arg ? arg.guildId : arg;

			return typeof id === "string" && this._saved.has(id);
		});
	}

	/**
	 * Gets the saved permissions a locked server has to sync.
	 *
	 * @param config The server's settings.
	 * @returns The commands with their permissions, or null when it isn't locked.
	 */
	public static commands(config: GuildConfig): ReturnType<typeof commandsToSync> | null {
		const saved = this._saved.get(config.id);

		return saved ? commandsToSync(saved, config.data) : null;
	}

	/**
	 * Answers an interaction in a locked server: what's off, and where to sync. Servers can't
	 * change this message.
	 *
	 * @param interaction The interaction.
	 */
	public static async refuse(interaction: Interaction<"guild">): Promise<void> {
		if (interaction.isAutocomplete()) {
			await client.respondToAutocomplete(interaction.id, interaction.token, {
				choices: []
			});
			return;
		}

		const config = await ConfigManager.getGuildConfig(interaction.guildId);
		const { data } = config;
		const commands = (this.commands(config) ?? []).map(({ name }) =>
			name === "Report Message" ? `**${name}**` : `\`/${name}\``
		);
		const features = [
			data.message_reports.enabled && "message reports",
			data.ban_requests.enabled && "ban requests",
			data.highlights.enabled && "highlights",
			data.quick_actions.mutes.enabled && "quick mutes",
			data.quick_actions.purges.enabled && "quick purges"
		].filter(feature => feature !== false);

		await client.createInteractionReply(interaction, {
			content: [
				"**Repaint is locked in this server until its command permissions are synced from v1.**",
				`These commands had their own permissions: ${commands.join(", ")}.`,
				features.length
					? `Until they're synced, every command is disabled, and so are these features: ${features.join(", ")}.`
					: "Until they're synced, every command is disabled.",
				"Someone with the Manage Server and Manage Roles permissions can sync them from the dashboard."
			].join("\n"),
			components: [
				{
					type: ComponentType.ActionRow,
					components: [
						{
							type: ComponentType.Button,
							style: ButtonStyle.Link,
							label: "Open dashboard",
							url: `${DASHBOARD_ORIGIN}/${interaction.guildId}/commands`
						}
					]
				}
			],
			flags: MessageFlags.Ephemeral
		});
	}

	/**
	 * Unlocks a server for good.
	 *
	 * @param guildId The server.
	 * @param userId Who synced its permissions.
	 */
	public static async unlock(guildId: Snowflake, userId: Snowflake): Promise<void> {
		await database
			.updateTable("ServerMigration")
			.set({ locked: false, synced_by: userId, synced_at: new Date() })
			.where("guild_id", "=", guildId)
			.execute();

		this._saved.delete(guildId);
		log.info({ component: "migration", guildId, userId }, "Unlocked a server from v1.");
	}
}

/**
 * Reads the permissions a locked server has to set again, under the IDs its commands have now.
 *
 * @param context The authorized server.
 * @returns Each command and its permissions, without roles, members and channels that are gone.
 * @throws DashboardError when its commands aren't registered yet, or the user can't set them.
 */
export async function getSavedPermissions({
	guild,
	actor,
	config
}: DashboardContext): Promise<ResponseInput<typeof rpcRequestSavedPermissions>> {
	const saved = MigrationLock.commands(config);

	if (!saved) throw new DashboardError("This server's permissions are already synced.");

	const { permissions } = await client.fetchGuildMember(guild.id, actor, { force: true });

	if (
		guild.ownerId !== actor &&
		!permissions.has(PermissionFlagsBits.Administrator) &&
		!permissions.has(PermissionFlagsBits.ManageGuild | PermissionFlagsBits.ManageRoles)
	)
		throw new DashboardError(
			"You need the Manage Server and Manage Roles permissions to sync command permissions."
		);

	const commands: ResponseInput<typeof rpcRequestSavedPermissions> = [];

	for (const command of saved) {
		const id = GuildCommandManager.commandId(guild.id, command.name);

		if (!id)
			throw new DashboardError(
				"Repaint is still adding its commands to this server. Try again in a few minutes."
			);

		const kept: SavedOverride[] = [];
		for (const entry of command.permissions)
			if (await isPresent(guild.id, entry)) kept.push(entry);

		commands.push({ id, name: command.name, permissions: kept });
	}

	return commands;
}

/**
 * Unlocks a server, once Discord shows that every saved permission is set.
 *
 * @param context The authorized server.
 * @returns True.
 * @throws DashboardError when one isn't.
 */
export async function unlockServer(context: DashboardContext): Promise<true> {
	const { guild, actor } = context;
	const expected = await getSavedPermissions(context);
	const current = await client.fetchGuildApplicationCommandsPermissions(
		client.applicationId,
		guild.id
	);
	const missing = expected.filter(command => {
		const set = current.get(command.id)?.permissions ?? [];

		return !command.permissions.every(entry =>
			set.some(
				found =>
					found.id === entry.id &&
					found.type === entry.type &&
					found.permission === entry.permission
			)
		);
	});

	if (missing.length)
		throw new DashboardError(
			`Discord doesn't show the permissions of ${missing.map(command => command.name).join(", ")} yet. Sync them again.`
		);

	await MigrationLock.unlock(guild.id, actor);

	return true;
}

/**
 * Checks whether what an override is for still exists. Discord may refuse a command's whole list
 * over one that doesn't.
 */
async function isPresent(guildId: Snowflake, entry: SavedOverride): Promise<boolean> {
	if (entry.type === ApplicationCommandPermissionType.Role)
		return client.state.getGuildRoles(guildId).some(role => role.id === entry.id);

	if (entry.type === ApplicationCommandPermissionType.Channel)
		return (
			// The server's ID less one stands for every channel.
			entry.id === String(BigInt(guildId) - 1n) ||
			client.state.getGuildChannels(guildId).some(channel => channel.id === entry.id)
		);

	try {
		await client.fetchGuildMember(guildId, entry.id);
		return true;
	} catch (error) {
		if (isDiscordNotFoundError(error)) return false;
		throw error;
	}
}
