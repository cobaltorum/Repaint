import { describe, expect, test } from "bun:test";
import { ApplicationCommandOptionType } from "@discordjs/core";
import type { GuildConfig } from "@config/GuildConfig.js";
import type { Command } from "@handlers/Commands.js";
import { runCommand, runningCommandUsage } from "@handlers/Usage.js";

const command = {
	name: "warn",
	flags: [{ keys: ["evidence", "e"], parseValue: true }],
	executeMessage: () => null,
	applicationCommand: {
		name: "warn",
		options: [
			{ name: "target", type: ApplicationCommandOptionType.User, required: true },
			{ name: "reason", type: ApplicationCommandOptionType.String }
		]
	}
} as unknown as Command;

const config = {
	data: {
		commands: { prefixes: ["!"] },
		infractions: { enforce_reason_on: ["Warn"], defaults: { mute_expiration: 1 } }
	}
} as unknown as Pick<GuildConfig, "data">;

describe("running command usage", () => {
	test("is empty outside a command", () => {
		expect(runningCommandUsage(config, "1")).toEqual({ command_usage: null, command_help: null });
	});

	test("describes the message form, with required reasons", () => {
		expect(runCommand(command, true, () => runningCommandUsage(config, "1"))).toEqual({
			command_usage: "!warn <target> <reason> [--evidence <value>]",
			command_help: "!help warn"
		});
	});

	test("describes the slash command", () => {
		expect(runCommand(command, false, () => runningCommandUsage(config, "1"))).toEqual({
			command_usage: "/warn <target> <reason>",
			command_help: "/help command:warn"
		});
	});

	test("follows the command across awaits", async () => {
		const usage = await runCommand(command, true, async () => {
			await Promise.resolve();
			return runningCommandUsage(config, "1");
		});
		expect(usage.command_help).toBe("!help warn");
	});
});
