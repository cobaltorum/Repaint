import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
	type APIApplicationCommandOption,
	ApplicationCommandType,
	PermissionFlagsBits
} from "@discordjs/core";
import {
	BUILT_IN_CONTENT_KINDS,
	BUILT_IN_REPORT_KINDS,
	BUILT_IN_RISK_KINDS,
	BuiltInCommandDefinitions,
	CASE_VARIABLE_DEFINITIONS,
	CustomCommandBaseVariableDefinitions,
	GuildConfigSchema,
	MEMBER_VARIABLE_DEFINITIONS,
	SCAN_VARIABLE_DEFINITIONS,
	SIGNAL_VARIABLE_DEFINITIONS,
	TIER_LIMITS,
	formatBytes
} from "@repaint/config";
import {
	AutomodMessageVariableDefinitions,
	CommonResponseVariableDefinitions,
	RESPONSE_DEFINITIONS,
	isGuildResponseKey,
	type ResponseKey,
	type ResponseVariableDefinitions
} from "@repaint/responses";
import { expect, test } from "vitest";
import { GuildConfig } from "@config/GuildConfig.js";
import { Command } from "@handlers/Commands.js";
import { formatUsage, guildRegistration } from "@handlers/Usage.js";
import { GUILD_ID, TestDiscord } from "../support/Discord.js";
import { testRuntime } from "../support/Runtime.js";

/** The bot's commands, one class per file. */
const COMMANDS = join(import.meta.dirname, "..", "..", "src", "commands");

/** Where the website's docs read the reference from. */
const DOCS = "../../../../website/src/docs/reference";

test("the docs' command reference is up to date (run with -u if not)", async () => {
	testRuntime.client = new TestDiscord().client;

	const config = new GuildConfig(GUILD_ID, GuildConfigSchema.parse({}));
	const commands = new Map<string, Command>();

	for (const file of readdirSync(COMMANDS)) {
		const { default: Constructor } = (await import(join(COMMANDS, file))) as {
			default: new () => Command;
		};
		const command = new Constructor();

		commands.set(command.name, command);
	}

	await snapshot(
		"commands",
		BuiltInCommandDefinitions.map(definition => {
			const command = commands.get(definition.name)!;
			const registration = guildRegistration(command, config);
			const permission =
				registration && "default_member_permissions" in registration
					? registration.default_member_permissions
					: null;

			return {
				name: command.name,
				description: command.description,
				aliases: definition.aliases,
				isOffByDefault: definition.isOffByDefault ?? false,
				feature: definition.feature ?? null,
				isMenu: registration?.type === ApplicationCommandType.Message,
				isMessage: command.executeMessage !== undefined,
				permissions: permissionNames(permission),
				slashUsage: formatUsage({ command, config, prefix: "!", message: false }),
				messageUsage: formatUsage({ command, config, prefix: "!", message: true }),
				options: options(
					registration && "options" in registration ? registration.options : []
				),
				flags: command.flags.map(flag => ({
					keys: flag.keys,
					takesValue: flag.parseValue
				})),
				examples: command.examples
			};
		})
	);
});

test("the docs' plan limits are up to date (run with -u if not)", async () => {
	await snapshot(
		"limits",
		Object.entries(TIER_LIMITS).map(([key, limit]) => ({
			key,
			label: limit.label,
			unit: limit.unit === "bytes" ? "" : limit.unit,
			values: Object.values(limit.values).map(value =>
				value === Infinity
					? "No limit"
					: limit.unit === "bytes"
						? formatBytes(value)
						: value.toLocaleString("en")
			)
		}))
	);
});

test("the docs' signals are up to date (run with -u if not)", async () => {
	await snapshot(
		"signals",
		[...BUILT_IN_CONTENT_KINDS, ...BUILT_IN_REPORT_KINDS, ...BUILT_IN_RISK_KINDS].map(
			kind => ({
				kind: kind.kind,
				label: kind.label,
				source: kind.source,
				weight: kind.weight,
				minConfidence: kind.minConfidence,
				hours: kind.expiresAfterMs / 3_600_000
			})
		)
	);
});

test("the docs' variables are up to date (run with -u if not)", async () => {
	await snapshot("variables", {
		common: variables(CommonResponseVariableDefinitions),
		command: variables(CustomCommandBaseVariableDefinitions),
		automod: variables(AutomodMessageVariableDefinitions),
		signal: variables(SIGNAL_VARIABLE_DEFINITIONS),
		case: variables(CASE_VARIABLE_DEFINITIONS),
		member: variables(MEMBER_VARIABLE_DEFINITIONS),
		scan: variables(SCAN_VARIABLE_DEFINITIONS)
	});
});

test("the docs' responses are up to date (run with -u if not)", async () => {
	const common = new Set(Object.keys(CommonResponseVariableDefinitions));

	// Most responses share their variables, so each is written once and referred to by its place.
	const shared = new Map<string, number>();
	const place = (variable: unknown) => {
		const key = JSON.stringify(variable);

		if (!shared.has(key)) shared.set(key, shared.size);

		return shared.get(key)!;
	};
	const responses = Object.entries(RESPONSE_DEFINITIONS)
		.filter(([key]) => isGuildResponseKey(key as ResponseKey))
		.map(([key, definition]) => ({
			key,
			label: definition.label,
			type: definition.type,
			variables: variables(definition.variables)
				.filter(variable => !common.has(variable.name))
				.map(place)
		}));

	await snapshot("responses", {
		variables: [...shared.keys()].map(key => JSON.parse(key) as unknown),
		responses
	});
});

/**
 * Compares a part of the reference with the file the docs read.
 */
async function snapshot(name: string, value: unknown): Promise<void> {
	await expect(`${JSON.stringify(value)}\n`).toMatchFileSnapshot(`${DOCS}/${name}.json`);
}

/**
 * The names of a command's default permissions.
 */
function permissionNames(bits: string | null | undefined): string[] {
	if (!bits) return [];

	return Object.entries(PermissionFlagsBits)
		.filter(([, bit]) => (BigInt(bits) & bit) === bit)
		.map(([name]) => name);
}

/**
 * A command's arguments, with a subcommand's inside it.
 */
function options(list: readonly APIApplicationCommandOption[] = []): unknown[] {
	return list.map(option => ({
		name: option.name,
		description: option.description,
		type: option.type,
		required: "required" in option && option.required === true,
		choices:
			"choices" in option && option.choices
				? option.choices.map(choice => choice.name)
				: undefined,
		options: "options" in option ? options(option.options) : undefined
	}));
}

/**
 * Variables as the docs list them.
 */
function variables(definitions: ResponseVariableDefinitions) {
	return Object.entries(definitions).map(([name, definition]) => ({
		name,
		type: definition.type,
		description: definition.description,
		isNullable: "nullable" in definition && definition.nullable === true
	}));
}
