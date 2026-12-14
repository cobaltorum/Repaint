import { PermissionFlagsBits } from "@discordjs/core";
import { GuildConfigSchema } from "@repaint/config";
import { InfractionAction } from "@repaint/database";
import { beforeEach, describe, expect, test } from "vitest";
import { GuildConfig } from "@config/GuildConfig.js";
import { isImmune } from "@lib/infractions/Infractions.js";
import { findMissingDiscordPermission, hasRoleHierarchy } from "@lib/Permissions.js";
import { GUILD_ID, OWNER_ID, TestDiscord } from "../support/Discord.js";
import { testRuntime } from "../support/Runtime.js";

let discord: TestDiscord;

beforeEach(() => {
	discord = new TestDiscord();
	testRuntime.client = discord.client;
});

/**
 * A server's settings, as the dashboard would save them.
 *
 * @param infractions Changes to the infraction settings.
 * @returns The settings.
 */
function config(infractions: Record<string, unknown> = {}): GuildConfig {
	return new GuildConfig(GUILD_ID, GuildConfigSchema.parse({ infractions }));
}

describe("role hierarchy", () => {
	test("a higher role may act on a lower one, never the other way", () => {
		const high = discord.member({ roles: [discord.role({ position: 5 })] });
		const low = discord.member({ roles: [discord.role({ position: 2 })] });

		expect(hasRoleHierarchy(high, low)).toBe(true);
		expect(hasRoleHierarchy(low, high)).toBe(false);
	});

	test("members sharing their highest role can't act on each other", () => {
		const role = discord.role({ position: 3 });

		expect(
			hasRoleHierarchy(
				discord.member({ roles: [role] }),
				discord.member({ roles: [role] })
			)
		).toBe(false);
	});

	test("nobody acts on the owner, and the owner acts on anyone", () => {
		const owner = discord.member({ id: OWNER_ID });
		const admin = discord.member({ roles: [discord.role({ position: 99 })] });

		expect(hasRoleHierarchy(admin, owner)).toBe(false);
		expect(hasRoleHierarchy(owner, admin)).toBe(true);
	});

	test("nobody acts on themselves", () => {
		const member = discord.member({ roles: [discord.role({ position: 5 })] });

		expect(hasRoleHierarchy(member, member)).toBe(false);
	});

	test("a member with no roles acts on nobody", () => {
		const plain = discord.member();
		const other = discord.member();

		expect(hasRoleHierarchy(plain, other)).toBe(false);
	});
});

describe("immunity", () => {
	test("a globally immune role covers every punishment", () => {
		const role = discord.role({ position: 1 });
		const settings = config({ immune_roles: { global: [role.id] } });
		const member = discord.member({ roles: [role] });

		for (const action of [
			InfractionAction.Warn,
			InfractionAction.Mute,
			InfractionAction.Kick,
			InfractionAction.Ban
		])
			expect(isImmune(member, action, settings)).toBe(true);
	});

	test("a role immune to one punishment is only immune to that one", () => {
		const role = discord.role({ position: 1 });
		const settings = config({ immune_roles: { mute: [role.id] } });
		const member = discord.member({ roles: [role] });

		expect(isImmune(member, InfractionAction.Mute, settings)).toBe(true);
		expect(isImmune(member, InfractionAction.Ban, settings)).toBe(false);
	});

	test("undoing a punishment is never blocked by immunity", () => {
		const role = discord.role({ position: 1 });
		const settings = config({ immune_roles: { global: [role.id] } });
		const member = discord.member({ roles: [role] });

		expect(isImmune(member, InfractionAction.Unmute, settings)).toBe(false);
		expect(isImmune(member, InfractionAction.Unban, settings)).toBe(false);
	});
});

describe("acting through Repaint needs the Discord permission", () => {
	test("an administrator may do anything", async () => {
		const admin = discord.member({
			roles: [
				discord.role({ position: 1, permissions: PermissionFlagsBits.Administrator })
			]
		});

		expect(
			await findMissingDiscordPermission({
				config: config(),
				member: admin,
				action: "Ban",
				skipsCommand: true
			})
		).toBeNull();
	});

	test("a timed-out moderator may do nothing", async () => {
		const moderator = discord.member({
			roles: [discord.role({ position: 1, permissions: PermissionFlagsBits.BanMembers })],
			timeoutUntil: new Date(Date.now() + 60_000)
		});

		expect(
			await findMissingDiscordPermission({
				config: config(),
				member: moderator,
				action: "Ban",
				skipsCommand: true
			})
		).toBe("you're timed out");
	});

	test("each action needs its own permission", async () => {
		const moderator = discord.member({
			roles: [discord.role({ position: 1, permissions: PermissionFlagsBits.KickMembers })]
		});
		const check = (action: "Kick" | "Ban") =>
			findMissingDiscordPermission({
				config: config(),
				member: moderator,
				action,
				skipsCommand: true
			});

		expect(await check("Kick")).toBeNull();
		expect(await check("Ban")).toBe("you need the Ban Members permission");
	});

	test("deleting messages is judged in the channel, after its overwrites", async () => {
		const role = discord.role({
			position: 1,
			permissions: PermissionFlagsBits.ManageMessages
		});
		const moderator = discord.member({ roles: [role] });
		const open = discord.channel();
		const locked = discord.channel([
			{ id: role.id, deny: PermissionFlagsBits.ManageMessages }
		]);
		const check = (channel: typeof open) =>
			findMissingDiscordPermission({
				config: config(),
				member: moderator,
				action: "Delete",
				channel,
				skipsCommand: true
			});

		expect(await check(open)).toBeNull();
		expect(await check(locked)).toBe(
			`you need the Manage Messages permission in <#${locked.id}>`
		);
	});
});
