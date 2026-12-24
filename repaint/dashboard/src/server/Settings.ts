import { createServerFn } from "@tanstack/react-start";
import {
	BuiltInCommandDefinitions,
	CustomCommandObjectSchema,
	CustomCommandPresetNames,
	GuildConfigSchema,
	createCustomCommandPreset,
	assertDashboardGrants,
	checkTierLimits,
	findDictionaryIssues,
	getWebhookDestinations,
	ThresholdMessageVariableDefinitions,
	webhooksOf,
	type LogWebhook,
	isTierId,
	isTierLimitKey,
	resolveLimits,
	FREE_TIER,
	type ServerLimits,
	type TierLimitKey,
	DefaultGuildConfig,
	CustomCommandBaseVariableDefinitions,
	CustomCommandDoneTemplate,
	CustomCommandMessageDefaults,
	CustomCommandMessageKinds,
	CustomCommandMessageVariables,
	CustomCommandSchema,
	analyzeCustomCommand,
	listCustomCommandMessageResponses
} from "@repaint/config";
import type {
	DashboardFlowTest,
	NativeAutomodRuleSummary,
	DashboardBotErrors,
	DashboardKeyPreview,
	DashboardRedemption,
	DashboardPluginKeyReply,
	DashboardPlugins,
	DashboardPluginWebhookReply,
	DashboardReviewReply,
	DashboardPlan
} from "@repaint/dashboard-contracts";
import {
	AutomodMessageVariableDefinitions,
	RESPONSE_DEFINITIONS,
	compileResponse,
	getResponseFormat,
	CommonResponseVariableDefinitions,
	ExecutorMemberVariableDefinitions,
	InfractionVariableDefinitions,
	TargetMemberVariableDefinitions,
	renderCompiledResponse,
	renderCompiledText,
	isGuildResponseKey,
	type ResponseVariableDefinitions,
	type ResponseTemplate,
	type ResponseBody,
	type ResponseAttachmentDefinition,
	type ResponseFormat,
	type ResponseKey
} from "@repaint/responses";
import { z } from "zod";
import type { Workspace } from "@/lib/Types";
import {
	authorize,
	callBot,
	enforceRateLimit,
	forgetGuildAccess,
	getClientIdentity,
	requireCaller,
	type BotOutput,
	type BotRequest
} from "./Bot";
import { verifyMutation, requireSession } from "./Session";
import { parseBoundedJson, redactDelivery, validateReferences } from "./Validation";

/**
 * A Discord ID.
 */
const GuildId = z.string().regex(/^\d{17,20}$/);

/**
 * Opens a server's settings: its saved configuration, its roles and channels, and its plan.
 * Webhook addresses are replaced before they leave the server.
 *
 * @returns The workspace.
 */
export const loadWorkspace = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId }))
	.handler(async ({ data }): Promise<Workspace> => {
		const { session, guild, canManageAccess, canModerate, isDeveloper, lockedCommands } =
			await authorize(data.guildId);

		await enforceRateLimit("workspace", session.id, { maximum: 30, window: 60_000 });

		const [state, result] = await Promise.all([
			callBot("GET /guilds/:guildId/state", { guildId: guild.id, actor: session.user.id }),
			callBot("GET /guilds/:guildId/config", { guildId: guild.id, actor: session.user.id })
		]);

		const publicChannels = new Set(state.publicChannelIds);
		const manageableChannels = new Set(state.manageableChannelIds);

		return {
			server: {
				id: guild.id,
				name: guild.name,
				iconUrl: guild.iconUrl,
				installed: true,
				available: true,
				canEditSettings: true
			},
			canManageAccess,
			canModerate,
			isDeveloper,
			lockedCommands,
			user: session.user,
			csrfToken: session.csrfToken,
			config: redactDelivery(GuildConfigSchema.parse(result.config)),
			revision: result.revision,
			commands: BuiltInCommandDefinitions,
			presets: CustomCommandPresetNames.map(name => ({
				name,
				command: CustomCommandObjectSchema.parse(
					createCustomCommandPreset(name, "command")
				)
			})),
			roles: state.roles.map(role => ({
				id: role.id,
				name: role.name,
				color: role.colors.primary
			})),
			channels: state.channels.map(channel => ({
				id: channel.id,
				name: channel.name ?? "",
				type: channel.type,
				isPublic: publicChannels.has(channel.id),
				isManageable: manageableChannels.has(channel.id)
			})),
			tier: result.plan.tier,
			limits: limitValues(result.plan),
			plan: {
				grants: result.plan.grants,
				storage: result.plan.storage,
				records: result.plan.records
			},
			instance: {
				hasOpenAI: result.hasOpenAI,
				hasAccountKey: result.hasAccountKey,
				readsStatuses: result.readsStatuses
			}
		};
	});

/**
 * Validates a whole draft and commits it through the bot, preserving delivery credentials.
 */
export const saveWorkspace = createServerFn({ method: "POST" })
	.validator(
		z.object({
			guildId: GuildId,
			csrfToken: z.string().max(128),
			revision: z.string().length(64),
			json: z.string().max(262144)
		})
	)
	.handler(async ({ data }) => {
		const { session, canManageAccess } = await authorize(data.guildId, true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("save", session.id, { maximum: 10, window: 60_000 });
		if (Buffer.byteLength(data.json) > 262144)
			throw new Error("The configuration exceeds 256 KiB.");
		const candidate = parseBoundedJson(data.json);
		const parsed = GuildConfigSchema.safeParse(candidate);
		if (!parsed.success)
			return {
				status: "invalid" as const,
				issues: parsed.error.issues.map(issue => ({
					path: issue.path.map(String),
					message: issue.message
				}))
			};
		const config = parsed.data;
		const snapshot = await callBot("GET /guilds/:guildId/state", {
			guildId: data.guildId,
			actor: session.user.id
		});
		try {
			for (const override of config.responses.overrides) {
				const definition = RESPONSE_DEFINITIONS[override.key];
				compileResponse(
					definition.type,
					definition.variables,
					override.template,
					true,
					getResponseFormat(override.key)
				);
			}
			for (const message of config.automod.messages)
				compileResponse("normal", AutomodMessageVariableDefinitions, message.template);
		} catch (error) {
			return {
				status: "invalid" as const,
				issues: [
					{
						path: ["responses"],
						message:
							error instanceof Error
								? error.message
								: "Invalid response template."
					}
				]
			};
		}
		const current = await callBot("GET /guilds/:guildId/config", {
			guildId: data.guildId,
			actor: session.user.id
		});
		const currentConfig = GuildConfigSchema.parse(current.config);
		if (current.revision !== data.revision)
			throw new Error("Configuration changed in another session. Reload before saving.");
		validateReferences(
			config,
			new Set(snapshot.channels.map(channel => channel.id)),
			new Set(snapshot.roles.map(role => role.id)),
			currentConfig
		);
		const issues = [
			...checkTierLimits(config, limitValues(current.plan), currentConfig),
			// Dictionaries are checked on save, so a stored config never fails to load over them.
			...findDictionaryIssues(config)
		];
		if (issues.length)
			return {
				status: "invalid" as const,
				issues: issues.map(issue => ({
					path: issue.path.map(String),
					message: issue.message
				}))
			};
		assertDashboardGrants({
			canManageAccess,
			current: currentConfig.dashboard,
			next: config.dashboard
		});
		const previousDestinations = getWebhookDestinations(currentConfig);
		// The bot gives one channel the same webhook, so a channel picked twice is asked for once.
		const created = new Map<string, LogWebhook>();

		for (const [index, destination] of getWebhookDestinations(config).entries()) {
			const previous = webhooksOf(previousDestinations[index]!);
			const ageRestricted = destination === config.detection.alerts;
			const webhooks: LogWebhook[] = [];

			for (const { channel_id: channelId } of webhooksOf(destination)) {
				let webhook =
					previous.find(entry => entry.channel_id === channelId) ??
					(ageRestricted ? undefined : created.get(channelId));

				if (!webhook) {
					webhook = await callBot("POST /guilds/:guildId/webhooks", {
						guildId: data.guildId,
						actor: session.user.id,
						channelId,
						ageRestricted
					});
					if (!ageRestricted) created.set(channelId, webhook);
				}

				webhooks.push(webhook);
			}

			if ("webhooks" in destination) destination.webhooks = webhooks;
			else destination.webhook = webhooks[0] ?? null;
		}

		const saved = await callBot(
			"PUT /guilds/:guildId/config",
			{ guildId: data.guildId, actor: session.user.id, config, revision: data.revision },
			{ timeout: 20_000 }
		);
		// The save may have changed who has access, so later reads ask the bot again.
		forgetGuildAccess(data.guildId);
		return {
			status: "saved" as const,
			json: JSON.stringify(redactDelivery(GuildConfigSchema.parse(saved.config))),
			revision: saved.revision
		};
	});

/**
 * Refreshes only retained bot state, without making Discord list requests.
 */
export const refreshSnapshot = createServerFn({ method: "POST" })
	.validator(z.object({ guildId: GuildId, csrfToken: z.string().max(128) }))
	.handler(async ({ data }) => {
		const session = await requireCaller();
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("snapshot-refresh", data.guildId, { maximum: 1, window: 15_000 });
		return callBot("GET /guilds/:guildId/state", {
			guildId: data.guildId,
			actor: session.user.id
		});
	});

/**
 * What a punishment's extra message can say: the punishment and the people in it. The responses
 * package only runs on the server, so the page asks for these.
 */
export const loadInfractionStepVariables = createServerFn({ method: "GET" }).handler(
	async (): Promise<ResponseVariableDefinitions> => {
		await requireSession();

		return {
			...CommonResponseVariableDefinitions,
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...InfractionVariableDefinitions
		};
	}
);

/**
 * The variables an escalation rule's messages can use.
 */
export const loadThresholdMessageVariables = createServerFn({ method: "GET" }).handler(
	async (): Promise<ResponseVariableDefinitions> => {
		await requireSession();

		return ThresholdMessageVariableDefinitions;
	}
);

/**
 * Finds the patterns that aren't valid regular expressions, as the bot reads them. The engine is
 * native, so the page can't check them itself.
 *
 * @returns The position of each invalid pattern.
 */
export const checkPatterns = createServerFn({ method: "POST" })
	.validator(z.object({ patterns: z.array(z.string().min(1).max(260)).max(5_000) }))
	.handler(async ({ data }): Promise<number[]> => {
		const session = await requireSession();

		await enforceRateLimit("check-patterns", session.id, { maximum: 30, window: 60_000 });

		const config = structuredClone(DefaultGuildConfig);

		config.dictionaries = [
			{ id: "check", name: "Check", type: "Patterns", entries: data.patterns }
		];

		return findDictionaryIssues(config).flatMap(issue =>
			issue.path[0] === "dictionaries" && typeof issue.path[3] === "number"
				? [issue.path[3]]
				: []
		);
	});

/**
 * What an automod message can say: the rule, what matched, and the member. The responses package
 * only runs on the server, so the page asks for these.
 */
export const loadAutomodMessageVariables = createServerFn({ method: "GET" }).handler(
	async (): Promise<ResponseVariableDefinitions> => {
		await requireSession();

		return AutomodMessageVariableDefinitions;
	}
);

/**
 * Lists the server's own Discord AutoMod rules, which Repaint can add follow-up actions to.
 */
export const loadNativeAutomodRules = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: z.string().regex(/^\d{17,20}$/) }))
	.handler(async ({ data }): Promise<NativeAutomodRuleSummary[]> => {
		const session = await requireCaller();

		await enforceRateLimit("native-automod-rules", session.id, {
			maximum: 20,
			window: 60_000
		});

		return callBot("GET /guilds/:guildId/automod-rules", {
			guildId: data.guildId,
			actor: session.user.id
		});
	});

/**
 * Runs the flows as they're set in the draft over the server's stored signals, and tells what
 * cases they'd have opened. Nothing is saved.
 */
export const testFlows = createServerFn({ method: "POST" })
	.validator(
		z.object({
			guildId: z.string().regex(/^\d{17,20}$/),
			csrfToken: z.string().max(128),
			detection: z.string().max(262_144)
		})
	)
	.handler(async ({ data }): Promise<DashboardFlowTest> => {
		const session = await requireCaller();

		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("flow-test", session.id, { maximum: 20, window: 60_000 });

		return callBot("POST /guilds/:guildId/flows/test", {
			guildId: data.guildId,
			actor: session.user.id,
			detection: data.detection
		});
	});

/**
 * A message a custom command sends outside its steps, such as when it's on cooldown.
 */
export type CustomCommandMessageKind = (typeof CustomCommandMessageKinds)[number];

/**
 * What the command editor needs beyond the server's settings: the variables every step has, and
 * each message's variables, the server responses that can stand in for it, and its default.
 */
export interface CustomCommandCatalog {
	readonly variables: ResponseVariableDefinitions;
	readonly messages: Readonly<
		Record<
			CustomCommandMessageKind,
			{
				readonly variables: ResponseVariableDefinitions;
				readonly responses: readonly { readonly key: string; readonly label: string }[];
				readonly defaultLabel: string;
				readonly template: ResponseTemplate;
			}
		>
	>;
}

/**
 * A command being edited, checked: its problems by path, and the variables each step position
 * adds to the base ones, or null when it's too broken to tell.
 */
export interface CustomCommandCheck {
	readonly issues: readonly { readonly path: string; readonly message: string }[];
	readonly scopes: Readonly<Record<string, ResponseVariableDefinitions>> | null;
}

/**
 * The command editor's catalog. It's the same for every server.
 */
export const loadCustomCommandCatalog = createServerFn({ method: "GET" }).handler(
	async (): Promise<CustomCommandCatalog> => {
		await requireSession();

		return {
			variables: CustomCommandBaseVariableDefinitions,
			messages: Object.fromEntries(
				CustomCommandMessageKinds.map(kind => {
					const fallback = CustomCommandMessageDefaults[kind];

					return [
						kind,
						{
							variables: CustomCommandMessageVariables[kind],
							responses: listCustomCommandMessageResponses(kind),
							defaultLabel: fallback
								? RESPONSE_DEFINITIONS[fallback].label
								: "Done.",
							template: fallback
								? RESPONSE_DEFINITIONS[fallback].default
								: CustomCommandDoneTemplate
						}
					];
				})
			) as unknown as CustomCommandCatalog["messages"]
		};
	}
);

/**
 * Checks a command as it's edited. Nothing is saved; saving checks the whole draft again.
 */
export const checkCustomCommand = createServerFn({ method: "POST" })
	.validator(z.object({ csrfToken: z.string().max(128), command: z.string().max(262_144) }))
	.handler(async ({ data }): Promise<CustomCommandCheck> => {
		const session = await requireSession();

		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("custom-command-check", session.id, {
			maximum: 240,
			window: 60_000
		});

		const command = parseBoundedJson(data.command);
		const issues: { path: string; message: string }[] = [];
		const checked = CustomCommandSchema.safeParse(command);

		if (!checked.success)
			for (const issue of checked.error.issues)
				issues.push({ path: issue.path.join("."), message: issue.message });

		const parsed = CustomCommandObjectSchema.safeParse(command);

		if (!parsed.success) return { issues, scopes: null };

		// The catalog has the base variables, so each scope lists only what the command adds.
		const scopes: Record<string, ResponseVariableDefinitions> = {};

		for (const [path, scope] of analyzeCustomCommand(parsed.data).scopes)
			scopes[path] = Object.fromEntries(
				Object.entries(scope).filter(
					([name]) => !Object.hasOwn(CustomCommandBaseVariableDefinitions, name)
				)
			);

		return { issues, scopes };
	});

/**
 * A message template checked and rendered with example values, as the message editor shows it.
 */
export type MessagePreview =
	| { readonly status: "ready"; readonly body: ResponseBody; readonly shortened: boolean }
	| { readonly status: "text"; readonly text: string }
	| { readonly status: "skipped" }
	| {
			readonly status: "invalid";
			readonly message: string;
			readonly path: readonly (string | number)[];
	  };

/**
 * Checks and renders a message template with the real response compiler. Nothing is saved, and
 * the result only goes back to the person editing, so the variables come from the editor.
 */
export const previewMessage = createServerFn({ method: "POST" })
	.validator(
		z.object({
			csrfToken: z.string().max(128),
			template: z.string().max(131_072),
			variables: z.string().max(131_072),
			values: z.string().max(65_536),
			format: z.enum(["message", "text"]).default("message")
		})
	)
	.handler(async ({ data }): Promise<MessagePreview> => {
		const session = await requireSession();

		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("message-preview", session.id, { maximum: 180, window: 60_000 });

		const template = parseBoundedJson(data.template);
		const variables = parseBoundedJson(data.variables);
		const values = parseBoundedJson(data.values);

		if (!isRecord(template)) return invalid("The message must be a JSON object.");
		if (!isRecord(variables) || !isRecord(values))
			throw new Error("Preview variables must be objects.");

		let compiled: ReturnType<typeof compileResponse>;

		try {
			compiled = compileResponse(
				"normal",
				variables as ResponseVariableDefinitions,
				template as ResponseTemplate,
				true,
				data.format
			);
		} catch (error) {
			const path = (error as { path?: unknown }).path;

			return invalid(
				error instanceof Error ? error.message : "This message can't be read.",
				Array.isArray(path) ? path : []
			);
		}

		// The guild only labels diagnostics, which never leave this preview.
		if (data.format === "text") {
			const result = renderCompiledText(compiled, "0", "preview", values);

			if (result.status === "ready") return { status: "text", text: result.text };
			if (result.status === "skipped") return { status: "skipped" };

			return invalid(result.diagnostic.message, result.diagnostic.path);
		}

		const result = renderCompiledResponse(compiled, "0", "preview", values);

		if (result.status === "ready")
			return { status: "ready", body: result.body, shortened: Boolean(result.shortened) };
		if (result.status === "skipped") return { status: "skipped" };

		return invalid(result.diagnostic.message, result.diagnostic.path);
	});

/**
 * Reads a server's limits from its plan, using its tier's value for any the plan lacks.
 *
 * @param plan The plan.
 * @returns The server's value for every limit.
 */
function limitValues(plan: DashboardPlan): ServerLimits {
	const limits: Record<TierLimitKey, number> = {
		...resolveLimits(isTierId(plan.tier) ? plan.tier : FREE_TIER)
	};

	// JSON carries "no limit" (Infinity) as null.
	for (const [key, limit] of Object.entries(plan.limits))
		if (isTierLimitKey(key)) limits[key] = (limit.value as number | null) ?? Infinity;

	return limits;
}

function invalid(message: string, path: readonly (string | number)[] = []): MessagePreview {
	return { status: "invalid", message, path };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * One response in the Responses list. Its variables and default load when it's opened, since all
 * of them together are several megabytes.
 */
export interface ResponseSummary {
	readonly key: string;
	readonly label: string;
}

/**
 * What the message editor needs for one response.
 */
export interface ResponseDetails {
	readonly key: string;
	readonly label: string;
	readonly format: ResponseFormat;
	readonly template: ResponseTemplate;
	readonly variables: ResponseVariableDefinitions;
	readonly attachments: Readonly<Record<string, ResponseAttachmentDefinition>>;
}

const guildKeys = (Object.keys(RESPONSE_DEFINITIONS) as ResponseKey[]).filter(key =>
	isGuildResponseKey(key as Parameters<typeof isGuildResponseKey>[0])
);

/**
 * Every response a server can rewrite. It's the same for every server.
 */
export const loadResponseList = createServerFn({ method: "GET" }).handler(
	async (): Promise<ResponseSummary[]> => {
		await requireSession();

		return guildKeys.map(key => ({
			key,
			label: RESPONSE_DEFINITIONS[key].label
		}));
	}
);

/**
 * One response's default, variables, and built-in files.
 */
export const loadResponse = createServerFn({ method: "GET" })
	.validator(z.object({ key: z.string().max(100) }))
	.handler(async ({ data }): Promise<ResponseDetails> => {
		await requireSession();

		const key = data.key as ResponseKey;

		if (!guildKeys.includes(key)) throw new Error("There's no response with that key.");

		const definition = RESPONSE_DEFINITIONS[key];

		return {
			key,
			label: definition.label,
			format: getResponseFormat(key),
			template: definition.default,
			variables: definition.variables,
			attachments: "attachments" in definition ? definition.attachments : {}
		};
	});

/**
 * One page of the server's error log, newest first.
 */
export const loadErrors = createServerFn({ method: "GET" })
	.validator(
		z.object({
			guildId: GuildId,
			cursor: z
				.string()
				.max(256)
				.regex(/^[a-zA-Z0-9_-]+$/)
				.optional()
		})
	)
	.handler(async ({ data }): Promise<DashboardBotErrors> => {
		const session = await requireCaller();

		await enforceRateLimit("bot-errors", session.id, { maximum: 30, window: 60_000 });

		return callBot("GET /guilds/:guildId/errors", {
			guildId: data.guildId,
			actor: session.user.id,
			cursor: data.cursor
		});
	});

/**
 * Takes errors off the log once they're fixed, or all of them when given null. An error that
 * happens again comes back.
 */
export const deleteErrors = createServerFn({ method: "POST" })
	.validator(
		z.object({
			guildId: GuildId,
			csrfToken: z.string().max(128),
			ids: z
				.array(z.string().regex(/^[a-f0-9]{32}$/))
				.min(1)
				.max(100)
				.nullable()
		})
	)
	.handler(async ({ data }) => {
		const session = await requireCaller(true);

		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("bot-errors-delete", session.id, { maximum: 30, window: 60_000 });

		return callBot("DELETE /guilds/:guildId/errors", {
			guildId: data.guildId,
			actor: session.user.id,
			ids: data.ids
		});
	});

/** The one message for any key that can't be used, so nobody learns which keys exist. */
const INVALID_KEY = "This key is invalid or has already been used.";

/** How many keys one person, or one browser, may try every 10 minutes. */
const KEY_ATTEMPTS = { maximum: 5, window: 600_000 };

const KeyRequest = z.object({
	guildId: z.string().regex(/^\d{17,20}$/),
	csrfToken: z.string().max(128),
	code: z.string().trim().min(1).max(64)
});

/**
 * What looking up or redeeming a key gave.
 */
export type KeyResult<Value> =
	| { readonly status: "ready"; readonly value: Value }
	| { readonly status: "invalid"; readonly message: string };

/**
 * Shows what a key would give the server before it's redeemed. Each look counts as an attempt.
 */
export const previewKey = createServerFn({ method: "POST" })
	.validator(KeyRequest)
	.handler(async ({ data }): Promise<KeyResult<DashboardKeyPreview>> => {
		const preview = await requestKey("POST /guilds/:guildId/plan-key/preview", data);

		return preview
			? { status: "ready", value: preview }
			: { status: "invalid", message: INVALID_KEY };
	});

/**
 * Redeems a key for the server.
 */
export const redeemKey = createServerFn({ method: "POST" })
	.validator(KeyRequest)
	.handler(async ({ data }): Promise<KeyResult<DashboardRedemption>> => {
		const redemption = await requestKey("POST /guilds/:guildId/plan-key", data);

		return redemption
			? { status: "ready", value: redemption }
			: { status: "invalid", message: INVALID_KEY };
	});

/**
 * Checks the sign-in, the CSRF token, the attempt limits and Manage Server, then asks the bot.
 *
 * @throws When the member can't manage the server or has tried too many keys.
 */
async function requestKey<
	R extends "POST /guilds/:guildId/plan-key/preview" | "POST /guilds/:guildId/plan-key"
>(route: R, data: z.infer<typeof KeyRequest>): Promise<BotOutput<R>> {
	const { session, guild } = await authorize(data.guildId, true);

	verifyMutation(session, data.csrfToken);
	await enforceRateLimit("redeem", session.id, KEY_ATTEMPTS);
	await enforceRateLimit("redeem-client", getClientIdentity(), KEY_ATTEMPTS);

	// Dashboard access isn't enough: a plan changes what the server pays for.
	if (!guild.manageable)
		throw new Error("You need the Manage Server permission to redeem a key here.");

	return callBot(
		route,
		// Both key routes take the same request.
		{ guildId: data.guildId, actor: session.user.id, code: data.code } as BotRequest<R>,
		{ unansweredMessage: "Repaint didn't respond. Try again shortly." }
	);
}

/**
 * What every key or webhook change holds.
 */
const PluginChange = z.object({ guildId: GuildId, csrfToken: z.string().max(128) });

/**
 * Checks a key or webhook change: the user may change settings, it came from the dashboard, and
 * it isn't one too many.
 */
async function authorizeChange(data: z.output<typeof PluginChange>) {
	const { session } = await authorize(data.guildId, true);

	verifyMutation(session, data.csrfToken);
	await enforceRateLimit("plugin-keys", session.id, { maximum: 10, window: 60_000 });

	return { guildId: data.guildId, actor: session.user.id };
}

/**
 * Reads a server's plugin apps, keys and webhooks, and where apps call the API.
 */
export const loadPlugins = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId }))
	.handler(async ({ data }): Promise<DashboardPlugins & { apiOrigin: string | null }> => {
		const session = await requireCaller();

		await enforceRateLimit("plugins", session.id, { maximum: 30, window: 60_000 });

		const plugins = await callBot("GET /guilds/:guildId/plugins", {
			guildId: data.guildId,
			actor: session.user.id
		});

		return { ...plugins, apiOrigin: process.env.API_ORIGIN?.replace(/\/$/, "") || null };
	});

/**
 * Makes a key for a connected app. Its secret is shown this once.
 */
export const createPluginKey = createServerFn({ method: "POST" })
	.validator(
		PluginChange.extend({
			appId: z.string().max(40),
			name: z.string().trim().min(1).max(40),
			kinds: z.array(z.string().max(100)).max(30),
			requestsPerMinute: z.number().int().min(1).max(100_000).nullable()
		})
	)
	.handler(async ({ data }): Promise<DashboardPluginKeyReply> =>
		callBot("POST /guilds/:guildId/plugins/:appId/keys", {
			...(await authorizeChange(data)),
			appId: data.appId,
			name: data.name,
			kinds: data.kinds,
			requestsPerMinute: data.requestsPerMinute
		})
	);

/**
 * Replaces a key. The old one keeps working for the hours given.
 */
export const rotatePluginKey = createServerFn({ method: "POST" })
	.validator(
		PluginChange.extend({
			keyId: z.string().max(32),
			overlapHours: z.number().int().min(0).max(720)
		})
	)
	.handler(async ({ data }): Promise<DashboardPluginKeyReply> =>
		callBot("POST /guilds/:guildId/plugin-keys/:keyId/rotate", {
			...(await authorizeChange(data)),
			keyId: data.keyId,
			overlapHours: data.overlapHours
		})
	);

/**
 * Revokes a key at once.
 */
export const revokePluginKey = createServerFn({ method: "POST" })
	.validator(PluginChange.extend({ keyId: z.string().max(32) }))
	.handler(async ({ data }): Promise<DashboardReviewReply> =>
		callBot("DELETE /guilds/:guildId/plugin-keys/:keyId", {
			...(await authorizeChange(data)),
			keyId: data.keyId
		})
	);

/**
 * Sets where an app hears of its cases. Its signing secret is shown this once.
 */
export const setPluginWebhook = createServerFn({ method: "POST" })
	.validator(PluginChange.extend({ appId: z.string().max(40), url: z.string().min(1).max(500) }))
	.handler(async ({ data }): Promise<DashboardPluginWebhookReply> =>
		callBot("PUT /guilds/:guildId/plugins/:appId/webhook", {
			...(await authorizeChange(data)),
			appId: data.appId,
			url: data.url
		})
	);

/**
 * Stops an app's webhook.
 */
export const removePluginWebhook = createServerFn({ method: "POST" })
	.validator(PluginChange.extend({ appId: z.string().max(40) }))
	.handler(async ({ data }): Promise<DashboardReviewReply> =>
		callBot("DELETE /guilds/:guildId/plugins/:appId/webhook", {
			...(await authorizeChange(data)),
			appId: data.appId
		})
	);
