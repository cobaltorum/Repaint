import { APIApplicationCommandOption } from "@discordjs/core";
import { RateLimitError } from "@discordjs/rest";
import { GuildConfigSchema } from "@repaint/config";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GuildConfig } from "@config/GuildConfig.js";
import { Command } from "@handlers/Commands.js";
import { GuildCommandManager, RegistrationQueue } from "@handlers/Registration.js";
import { guildRegistration } from "@handlers/Usage.js";
import Lock from "@root/commands/Lock.js";
import Mute from "@root/commands/Mute.js";
import Request from "@root/commands/Request.js";
import { GUILD_ID, TestDiscord } from "../support/Discord.js";
import { testRuntime } from "../support/Runtime.js";

beforeEach(() => {
	testRuntime.client = new TestDiscord().client;
});

/**
 * A server's settings, as the dashboard would save them.
 */
function config(data: Record<string, unknown> = {}): GuildConfig {
	return new GuildConfig(GUILD_ID, GuildConfigSchema.parse(data));
}

/**
 * The options a server registers for a command, with `!` after the required ones.
 */
function options(command: Command, data: Record<string, unknown>): string[] {
	const registration = guildRegistration(command, config(data))!;
	let list = ("options" in registration && registration.options) || [];
	const first = list[0] as APIApplicationCommandOption | undefined;

	if (first && "options" in first && first.options) list = first.options;

	return (list as { name: string; required?: boolean }[]).map(
		option => option.name + (option.required ? "!" : "")
	);
}

describe("which arguments a server requires", () => {
	test("a required reason moves ahead of the optional arguments", () => {
		const infractions = { defaults: { mute_expiration: "1h" } };

		expect(
			options(new Mute(), { infractions: { ...infractions, enforce_reason_on: [] } })
		).toEqual(["target!", "expiration", "reason", ...evidenceOptions()]);
		expect(
			options(new Mute(), { infractions: { ...infractions, enforce_reason_on: ["Mute"] } })
		).toEqual(["target!", "reason!", "expiration", ...evidenceOptions()]);
	});

	test("a mute needs a length when there's no default", () => {
		expect(
			options(new Mute(), {
				infractions: { defaults: { mute_expiration: null }, enforce_reason_on: [] }
			}).slice(0, 2)
		).toEqual(["target!", "expiration!"]);
	});

	test("locks and ban requests follow their own settings", () => {
		expect(options(new Lock(), { lockdown: { enforce_reason: true } })[0]).toBe("reason!");
		expect(options(new Lock(), { lockdown: { enforce_reason: false } })).not.toContain(
			"reason!"
		);
		expect(
			options(new Request(), { ban_requests: { enforce_submission_reason: true } })
		).toEqual(["target!", "reason!", "duration"]);
		expect(
			options(new Request(), { ban_requests: { enforce_submission_reason: false } })
		).toEqual(["target!", "duration", "reason"]);
	});
});

/** The options after the reason, which no setting changes. */
function evidenceOptions(): string[] {
	const registration = new Mute().applicationCommand as { options: { name: string }[] };

	return registration.options.slice(3).map(option => option.name);
}

describe("which commands are on", () => {
	test("feature commands start off, punishments and the rest start on", () => {
		const defaults = config();

		for (const name of ["request", "Report Message", "quick", "User Info"])
			expect(defaults.isCommandEnabled(name), name).toBe(false);
		for (const name of ["ban", "warn", "evidence", "massban", "Punish", "purge", "help"])
			expect(defaults.isCommandEnabled(name), name).toBe(true);
	});

	test("turning on a feature turns on its commands, unless one is off by itself", () => {
		const reports = config({
			message_reports: { enabled: true },
			commands: { overrides: { "clear-reports": { enabled: false } } }
		});

		expect(reports.isCommandEnabled("Report Message")).toBe(true);
		expect(reports.isCommandEnabled("clear-reports")).toBe(false);
	});
});

test("only registrations fail instead of waiting out a rate limit", () => {
	const guild = "/applications/:id/guilds/:id/commands";

	expect(GuildCommandManager.isRegistration({ method: "PUT", route: guild })).toBe(true);
	expect(GuildCommandManager.isRegistration({ method: "GET", route: guild })).toBe(false);
	expect(
		GuildCommandManager.isRegistration({ method: "PUT", route: "/guilds/:id/bans/:id" })
	).toBe(false);
});

describe("the registration queue", () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	/**
	 * What Discord's client throws for a limited request.
	 */
	function limited(retryAfter: number, global = false): RateLimitError {
		return new RateLimitError({
			global,
			method: "PUT",
			url: "",
			route: "",
			majorParameter: "",
			hash: "",
			limit: 1,
			timeToReset: retryAfter,
			retryAfter,
			sublimitTimeout: 0,
			scope: "user"
		});
	}

	test("a burst of saves registers once", async () => {
		const register = vi.fn(() => Promise.resolve());
		const queue = new RegistrationQueue(register);

		queue.add("a", true);
		await vi.advanceTimersByTimeAsync(3_000);
		queue.add("a", true);
		await vi.advanceTimersByTimeAsync(3_000);
		expect(register).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(60_000);
		expect(register).toHaveBeenCalledTimes(1);
	});

	test("a save goes ahead of servers that were already waiting", async () => {
		const order: string[] = [];
		const queue = new RegistrationQueue(async id => void order.push(id));

		queue.add("a");
		queue.add("b");
		queue.add("saved", true);
		await vi.advanceTimersByTimeAsync(5_000);

		expect(order).toEqual(["saved", "a", "b"]);
	});

	test("a limited server waits while the others carry on, even if it's saved again", async () => {
		const order: string[] = [];
		let isLimited = true;
		const queue = new RegistrationQueue(async id => {
			order.push(id);
			if (id === "a" && isLimited) {
				isLimited = false;
				throw limited(3_600_000);
			}
		});

		queue.add("a");
		queue.add("b");
		await vi.advanceTimersByTimeAsync(5_000);
		queue.add("a", true);
		await vi.advanceTimersByTimeAsync(3_000_000);
		expect(order).toEqual(["a", "b"]);

		await vi.advanceTimersByTimeAsync(600_000);
		expect(order).toEqual(["a", "b", "a"]);
	});

	test("a limit on the whole bot pauses everything", async () => {
		const order: string[] = [];
		let isLimited = true;
		const queue = new RegistrationQueue(async id => {
			order.push(id);
			if (isLimited) {
				isLimited = false;
				throw limited(60_000, true);
			}
		});

		queue.add("a");
		queue.add("b");
		await vi.advanceTimersByTimeAsync(30_000);
		expect(order).toEqual(["a"]);

		await vi.advanceTimersByTimeAsync(40_000);
		expect([...order].sort()).toEqual(["a", "a", "b"]);
	});
});
