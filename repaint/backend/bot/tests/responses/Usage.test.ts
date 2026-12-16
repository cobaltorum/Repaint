import { GuildConfigSchema } from "@repaint/config";
import { describe, expect, test } from "vitest";
import { GuildConfig } from "@config/GuildConfig.js";
import { runCommand, runningCommandUsage } from "@handlers/Usage.js";
import Warn from "@root/commands/Warn.js";
import { TestDiscord } from "../support/Discord.js";
import { testRuntime } from "../support/Runtime.js";

testRuntime.client = new TestDiscord().client;

const command = new Warn();

const config = new GuildConfig(
	"100000000000000001",
	GuildConfigSchema.parse({
		commands: { prefixes: ["!"] },
		infractions: { enforce_reason_on: ["Warn"] }
	})
);

describe("running command usage", () => {
	test("is empty outside a command", () => {
		expect(runningCommandUsage(config, "1")).toEqual({
			command_usage: null,
			command_help: null
		});
	});

	test("describes the message form, with required reasons", () => {
		expect(runCommand(command, true, () => runningCommandUsage(config, "1"))).toEqual({
			command_usage:
				"!warn <target> [expiration] <reason> [--evidence <evidence>] [--messages <purge>] [--files] [--no-files]",
			command_help: "!help warn"
		});
	});

	test("describes the slash command", () => {
		expect(runCommand(command, false, () => runningCommandUsage(config, "1"))).toEqual({
			command_usage: "/warn <target> [expiration] <reason> [evidence] [file] [purge]",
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
