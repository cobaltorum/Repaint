import {
	APIApplicationCommandPermission,
	ApplicationCommandPermissionType,
	PermissionFlagsBits,
	Routes
} from "@discordjs/core";
import { GuildConfigSchema } from "@repaint/config";
import { RequestMethod } from "@discordjs/rest";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GuildConfig, NoChannelPermissionError } from "@config/GuildConfig.js";
import { GuildCommandManager } from "@handlers/Registration.js";
import Warn from "@root/commands/Warn.js";
import { GUILD_ID, TestDiscord } from "../support/Discord.js";
import { runtimeModule, testRuntime } from "../support/Runtime.js";

/** The application's ID, which Discord also uses for permissions that cover every command. */
const APPLICATION_ID = "800000000000000001";

/** The ID Discord gave /warn in the fixture server. */
const WARN_ID = "800000000000000002";

let discord: TestDiscord;

beforeEach(() => {
	discord = new TestDiscord();
	testRuntime.client = discord.client;
	Object.defineProperty(discord.client, "applicationId", { value: APPLICATION_ID });

	const warn = new Warn();
	vi.spyOn(GuildCommandManager, "commandId").mockImplementation((_, name) =>
		name === "warn" ? WARN_ID : null
	);
	runtimeModule.commandRegistry.set(warn.name, warn);
});

afterEach(() => {
	vi.restoreAllMocks();
	runtimeModule.commandRegistry.clear();
});

/**
 * Answers Discord's request for the server's command permissions.
 *
 * @param entries The permissions each command has, by command or application ID.
 */
function commandPermissions(entries: Record<string, APIApplicationCommandPermission[]>): void {
	discord.answer(
		RequestMethod.Get,
		Routes.guildApplicationCommandsPermissions(APPLICATION_ID, GUILD_ID),
		() =>
			Object.entries(entries).map(([id, permissions]) => ({
				id,
				application_id: APPLICATION_ID,
				guild_id: GUILD_ID,
				permissions
			}))
	);
}

/**
 * The server's settings, fresh each time, so permissions are fetched again.
 *
 * @returns The settings.
 */
function config(): GuildConfig {
	return new GuildConfig(GUILD_ID, GuildConfigSchema.parse({}));
}

describe("who may run a command", () => {
	test("without overrides, /warn needs Timeout Members", async () => {
		commandPermissions({});
		const moderator = discord.member({
			roles: [
				discord.role({ position: 1, permissions: PermissionFlagsBits.ModerateMembers })
			]
		});

		expect(await config().canExecuteApplicationCommand(moderator, "warn")).toBe(true);
		expect(await config().canExecuteApplicationCommand(discord.member(), "warn")).toBe(false);
	});

	test("a command that isn't registered yet uses its default permission", async () => {
		vi.spyOn(GuildCommandManager, "commandId").mockReturnValue(null);
		commandPermissions({});
		const moderator = discord.member({
			roles: [
				discord.role({ position: 1, permissions: PermissionFlagsBits.ModerateMembers })
			]
		});

		expect(await config().canExecuteApplicationCommand(moderator, "warn")).toBe(true);
		expect(await config().canExecuteApplicationCommand(discord.member(), "warn")).toBe(false);
	});

	test("its aliases are checked like the command", async () => {
		commandPermissions({});

		expect(await config().canExecuteApplicationCommand(discord.member(), "w")).toBe(false);
	});

	test("an administrator may run anything", async () => {
		const admin = discord.member({
			roles: [
				discord.role({ position: 1, permissions: PermissionFlagsBits.Administrator })
			]
		});

		expect(await config().canExecuteApplicationCommand(admin, "warn")).toBe(true);
	});

	test("a command that doesn't exist can't be run", async () => {
		commandPermissions({});

		expect(await config().canExecuteApplicationCommand(discord.member(), "nope")).toBe(false);
	});

	test("a role allowed the command may run it without the default permission", async () => {
		const helper = discord.role({ position: 1 });
		commandPermissions({
			[WARN_ID]: [
				{ id: helper.id, type: ApplicationCommandPermissionType.Role, permission: true }
			]
		});

		expect(
			await config().canExecuteApplicationCommand(
				discord.member({ roles: [helper] }),
				"warn"
			)
		).toBe(true);
	});

	test("a role denied the command loses it, even with the default permission", async () => {
		const role = discord.role({
			position: 1,
			permissions: PermissionFlagsBits.ModerateMembers
		});
		commandPermissions({
			[WARN_ID]: [
				{ id: role.id, type: ApplicationCommandPermissionType.Role, permission: false }
			]
		});

		expect(
			await config().canExecuteApplicationCommand(
				discord.member({ roles: [role] }),
				"warn"
			)
		).toBe(false);
	});

	test("one allowed role is enough when another is denied", async () => {
		const allowed = discord.role({ position: 1 });
		const denied = discord.role({ position: 2 });
		commandPermissions({
			[WARN_ID]: [
				{
					id: allowed.id,
					type: ApplicationCommandPermissionType.Role,
					permission: true
				},
				{
					id: denied.id,
					type: ApplicationCommandPermissionType.Role,
					permission: false
				}
			]
		});

		expect(
			await config().canExecuteApplicationCommand(
				discord.member({ roles: [allowed, denied] }),
				"warn"
			)
		).toBe(true);
	});

	test("a user override beats every role", async () => {
		const allowed = discord.role({ position: 1 });
		const member = discord.member({ roles: [allowed] });
		commandPermissions({
			[WARN_ID]: [
				{
					id: allowed.id,
					type: ApplicationCommandPermissionType.Role,
					permission: true
				},
				{
					id: member.id,
					type: ApplicationCommandPermissionType.User,
					permission: false
				}
			]
		});

		expect(await config().canExecuteApplicationCommand(member, "warn")).toBe(false);
	});

	test("overrides for the whole app apply when the command has none of its own", async () => {
		const helper = discord.role({ position: 1 });
		commandPermissions({
			[APPLICATION_ID]: [
				{ id: helper.id, type: ApplicationCommandPermissionType.Role, permission: true }
			]
		});

		expect(
			await config().canExecuteApplicationCommand(
				discord.member({ roles: [helper] }),
				"warn"
			)
		).toBe(true);
	});
});

describe("where a command may be run", () => {
	/**
	 * A member who may use commands, and so /warn by default.
	 *
	 * @returns The member.
	 */
	const moderator = () =>
		discord.member({
			roles: [
				discord.role({
					position: 1,
					permissions:
						PermissionFlagsBits.UseApplicationCommands |
						PermissionFlagsBits.ModerateMembers |
						PermissionFlagsBits.ViewChannel
				})
			]
		});

	test("anywhere, without overrides", async () => {
		commandPermissions({});

		expect(
			await config().canExecuteApplicationCommandInChannel(
				moderator(),
				discord.channel(),
				"warn"
			)
		).toBe(true);
	});

	test("not where the channel denies Use Application Commands", async () => {
		commandPermissions({});
		const channel = discord.channel([
			{ id: GUILD_ID, deny: PermissionFlagsBits.UseApplicationCommands }
		]);

		expect(
			await config().canExecuteApplicationCommandInChannel(moderator(), channel, "warn")
		).toBe(NoChannelPermissionError.Channel);
	});

	test("not in a channel the command is turned off in", async () => {
		const channel = discord.channel();
		commandPermissions({
			[WARN_ID]: [
				{
					id: channel.id,
					type: ApplicationCommandPermissionType.Channel,
					permission: false
				}
			]
		});

		expect(
			await config().canExecuteApplicationCommandInChannel(moderator(), channel, "warn")
		).toBe(NoChannelPermissionError.OneCommand);
	});

	test("turning every channel off leaves out the ones turned back on", async () => {
		const allChannels = (BigInt(GUILD_ID) - 1n).toString();
		const open = discord.channel();
		const other = discord.channel();
		commandPermissions({
			[APPLICATION_ID]: [
				{
					id: allChannels,
					type: ApplicationCommandPermissionType.Channel,
					permission: false
				},
				{
					id: open.id,
					type: ApplicationCommandPermissionType.Channel,
					permission: true
				}
			]
		});

		expect(
			await config().canExecuteApplicationCommandInChannel(moderator(), open, "warn")
		).toBe(true);
		expect(
			await config().canExecuteApplicationCommandInChannel(moderator(), other, "warn")
		).toBe(NoChannelPermissionError.AllCommands);
	});
});
