import { randomBytes } from "node:crypto";
import {
	pluginNamespace,
	rpcRequestPluginCases,
	rpcRequestPluginHeartbeat,
	rpcRequestPluginManifest,
	rpcRequestPluginMe,
	rpcRequestPluginSignals
} from "@repaint/plugins";
import { Microservice, RequestOutput, ResponseInput } from "@repaint/rpc";
import { activePluginApps } from "@repaint/config";
import {
	DashboardPluginKeyReply,
	rpcRequestPluginKeyCreate,
	rpcRequestPluginKeyRevoke,
	rpcRequestPluginKeyRotate,
	rpcRequestPluginWebhookRemove,
	rpcRequestPluginWebhookSet,
	rpcRequestPlugins
} from "@repaint/dashboard-contracts";
import { postNotice, readWebhookAddress, PluginDelivery } from "@lib/plugins/Delivery.js";
import { listPluginCases, readPluginCase } from "@lib/plugins/Cases.js";
import {
	openSecret,
	readSecretKey,
	PluginStore,
	readKeyRequest,
	newSigningSecret,
	sealSecret
} from "@lib/plugins/Store.js";
import { getApplicationIdFromToken, captureError } from "@lib/Utils.js";
import { env } from "@root/Env.js";
import { client, database, pluginRedis } from "@root/Runtime.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { PluginGate } from "@lib/plugins/Gate.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";
import { byModerator, AuditLog } from "@lib/AuditLog.js";
import { DashboardContext } from "@lib/Dashboard.js";

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * Answers the Plugin API, keeps its keys and kinds, and sends apps word of their cases.
 */
export class PluginManager {
	/**
	 * The instance's key for webhook secrets, or null without one.
	 */
	public static readonly secretKey = readSecretKey(env.PLUGIN_SECRET_KEY);

	/**
	 * The plugin store.
	 */
	public static readonly store = new PluginStore({
		database,
		now: () => new Date(),
		random: randomBytes
	});

	/**
	 * Answers the API's calls.
	 */
	public static readonly gate = new PluginGate({
		store: PluginManager.store,
		server: async guildId => {
			if (!client.state.guilds.get(guildId)) return null;

			const config = await ConfigManager.getGuildConfig(guildId);

			return {
				detection: config.data.detection.enabled,
				plugins: config.data.detection.plugins,
				appLimit: config.limit("plugin_apps"),
				requestLimit: config.limit("api_requests_per_minute")
			};
		},
		registered: () => new Set(ConfigManager.global.plugins.apps.map(app => app.id)),
		count: (name, lastsMs) => PluginManager._count(name, lastsMs),
		graceMs: () => ConfigManager.global.plugins.version_grace_days * DAY_MS,
		submit: (guildId, appId, observation) =>
			DetectionManager.submit(guildId, { source: "Plugin", appId }, observation),
		cases: {
			list: (guildId, appId, after) => listPluginCases(database, guildId, appId, after),
			read: (guildId, appId, caseId) => readPluginCase(database, guildId, appId, caseId)
		},
		report: (guildId, code, operation) => {
			BotErrorManager.record({ code, guildId, operation });
		},
		now: () => Date.now()
	});

	/**
	 * Sends waiting notices, once a key is set.
	 */
	private static _delivery: PluginDelivery | null = null;

	/**
	 * Whether notices are being sent.
	 */
	private static _isDelivering = false;

	/**
	 * The day, in days since the epoch, old versions and keys were last dropped.
	 */
	private static _prunedDay = 0;

	/**
	 * Answers the API's calls on a microservice.
	 *
	 * @param service The plugin microservice.
	 */
	public static register(service: Microservice): void {
		const { gate } = PluginManager;

		service.handler(rpcRequestPluginMe, ({ request }) => gate.me(request));
		service.handler(rpcRequestPluginManifest, ({ request }) => gate.manifest(request));
		service.handler(rpcRequestPluginSignals, ({ request }) => gate.signals(request));
		service.handler(rpcRequestPluginHeartbeat, ({ request }) => gate.heartbeat(request));
		service.handler(rpcRequestPluginCases, ({ request }) => gate.cases(request));
	}

	/**
	 * Sends waiting notices. Called every 15 seconds.
	 *
	 * @returns A promise that resolves once they're sent or put off.
	 */
	public static async deliver(): Promise<void> {
		const key = PluginManager.secretKey;

		if (!key || PluginManager._isDelivering) return;

		PluginManager._delivery ??= new PluginDelivery({
			database,
			now: () => new Date(),
			guilds: () => [...client.state.guilds.keys()],
			open: sealed => openSecret(key, sealed),
			post: postNotice,
			report: (guildId, appId) => {
				BotErrorManager.record({
					code: "plugin_webhook_failing",
					guildId,
					operation: `Send word of cases to the plugin app ${appId}.`
				});
			},
			onError: (error, guildId) =>
				captureError(error, "Could not send a plugin notice.", { guild_id: guildId })
		});
		PluginManager._isDelivering = true;

		try {
			await PluginManager._delivery.tick();
		} finally {
			PluginManager._isDelivering = false;
		}
	}

	/**
	 * Drops kind versions no longer accepted and keys long dead, once a day.
	 *
	 * @returns A promise that resolves once they're dropped.
	 */
	public static async prune(): Promise<void> {
		const day = Math.floor(Date.now() / DAY_MS);

		if (day === PluginManager._prunedDay) return;

		await PluginManager.store.prune(ConfigManager.global.plugins.version_grace_days * DAY_MS);
		PluginManager._prunedDay = day;
	}

	/**
	 * Counts a request in Redis, within the plugin calls' own names, which is all their Redis user
	 * may touch.
	 *
	 * @param name What's counted.
	 * @param lastsMs How long the count lasts.
	 * @returns The count.
	 */
	private static async _count(name: string, lastsMs: number): Promise<number> {
		if (!pluginRedis) throw new Error("The Plugin API's Redis isn't set.");

		const key = `rpc:${pluginNamespace(getApplicationIdFromToken(env.BOT_TOKEN))}:rate:${name}`;
		const replies = await pluginRedis.multi().incr(key).pexpire(key, lastsMs).exec();
		const [error, total] = replies?.[0] ?? [new Error("Redis didn't count."), 0];

		if (error) throw error;

		return Number(total);
	}
}

/**
 * An hour, in milliseconds.
 */
const HOUR_MS = 3_600_000;

/**
 * How a webhook change is written in the audit log.
 */
const WEBHOOK_CHANGES = {
	set: "address set",
	changed: "address changed",
	new_secret: "signing secret replaced"
} as const;

/**
 * Reads the Plugins page: every app connected or still holding keys, with its declared kinds,
 * keys, webhook, and when it was last heard from.
 *
 * @param context The authorized guild.
 * @returns The page.
 */
export async function getPlugins({
	guild,
	config
}: DashboardContext): Promise<ResponseInput<typeof rpcRequestPlugins>> {
	const { store } = PluginManager;
	const [keys, states, webhooks] = await Promise.all([
		store.listKeys(guild.id),
		store.states(guild.id),
		store.webhooks(guild.id)
	]);
	const ids = [
		...new Set([
			...config.data.detection.plugins.apps.map(app => app.id),
			...keys.map(key => key.appId)
		])
	];
	const time = (date: Date | null | undefined) => date?.getTime() ?? null;

	return {
		registered: ConfigManager.global.plugins.apps.map(app => ({
			id: app.id,
			name: app.name
		})),
		appLimit: config.limit("plugin_apps"),
		requestLimit: config.limit("api_requests_per_minute"),
		canSetWebhooks: PluginManager.secretKey !== null,
		apps: await Promise.all(
			ids.map(async id => {
				const state = states.get(id);
				const webhook = webhooks.get(id);

				return {
					id,
					webhook: webhook
						? {
								url: webhook.url,
								deliveredAt: time(webhook.deliveredAt),
								failedAt: time(webhook.failedAt),
								failure: webhook.failure
							}
						: null,
					heardAt: time(state?.heardAt),
					signalAt: time(state?.signalAt),
					accepted: state?.accepted ?? 0,
					refused: state?.refused ?? 0,
					kinds: (await store.currentKinds(guild.id, id)).map(kind => ({
						kind: kind.kind,
						version: kind.version,
						label: kind.label,
						description: kind.description,
						display: kind.display,
						fields: kind.fields,
						weight: kind.weight,
						expiresAfter: kind.expires_after
					})),
					keys: keys
						.filter(key => key.appId === id)
						.map(key => ({
							id: key.id,
							name: key.name,
							kinds: key.kinds,
							requestsPerMinute: key.requestsPerMinute,
							createdAt: key.createdAt.getTime(),
							createdBy: key.createdBy,
							expiresAt: time(key.expiresAt),
							revokedAt: time(key.revokedAt),
							lastUsedAt: time(key.lastUsedAt),
							lastIp: key.lastIp
						}))
				};
			})
		)
	};
}

/**
 * Makes a key for a connected app. Its secret is shown this once.
 *
 * @param context The authorized guild and editor.
 * @param request The key's app, name, kinds, and limit.
 * @returns The key, or why there's none.
 */
export async function createPluginKey(
	{ guild, actor, config }: DashboardContext,
	request: RequestOutput<typeof rpcRequestPluginKeyCreate>
): Promise<ResponseInput<typeof rpcRequestPluginKeyCreate>> {
	const { store } = PluginManager;
	const scope = readKeyRequest({
		request,
		plugins: config.data.detection.plugins,
		appLimit: config.limit("plugin_apps"),
		requestLimit: config.limit("api_requests_per_minute"),
		registered: ConfigManager.global.plugins.apps,
		declared: await store.currentKinds(guild.id, request.appId)
	});

	if ("problem" in scope) return refused(scope.problem);

	const issued = await store.createKey(guild.id, request.appId, scope, actor);

	if (issued.status !== "issued")
		return refused("This app has as many keys as it may. Revoke one first.");

	AuditLog.record({
		guildId: guild.id,
		action: "plugin_key_made",
		actor: byModerator(actor),
		note: `${request.appId}, key ${issued.keyId}`
	});

	return issued;
}

/**
 * Replaces a key with a new one like it; the old one keeps working for the hours given.
 *
 * @param context The authorized guild and editor.
 * @param request The key, and how long the two overlap.
 * @returns The new key, or why there's none.
 */
export async function rotatePluginKey(
	{ guild, actor }: DashboardContext,
	{ keyId, overlapHours }: RequestOutput<typeof rpcRequestPluginKeyRotate>
): Promise<ResponseInput<typeof rpcRequestPluginKeyRotate>> {
	const { store } = PluginManager;
	const key = (await store.listKeys(guild.id)).find(entry => entry.id === keyId);
	const missing = refused(
		"That key can't be rotated. It may be revoked, or already on its way out."
	);

	if (!key) return missing;

	const issued = await store.rotateKey(guild.id, keyId, overlapHours * HOUR_MS, actor);

	if (issued.status === "not_found") return missing;
	if (issued.status === "too_many")
		return refused("This app has as many working keys as it may. Revoke one first.");

	AuditLog.record({
		guildId: guild.id,
		action: "plugin_key_rotated",
		actor: byModerator(actor),
		note: `${key.appId}, key ${keyId} replaced by ${issued.keyId}`
	});

	return issued;
}

/**
 * Revokes a key at once.
 *
 * @param context The authorized guild and editor.
 * @param request The key.
 * @returns What happened.
 */
export async function revokePluginKey(
	{ guild, actor }: DashboardContext,
	{ keyId }: RequestOutput<typeof rpcRequestPluginKeyRevoke>
): Promise<ResponseInput<typeof rpcRequestPluginKeyRevoke>> {
	if (!(await PluginManager.store.revokeKey(guild.id, keyId)))
		return { done: false, message: "That key was already revoked, or isn't there." };

	AuditLog.record({
		guildId: guild.id,
		action: "plugin_key_revoked",
		actor: byModerator(actor),
		note: `Key ${keyId}`
	});

	return { done: true, message: "Revoked the key. It stopped working at once." };
}

/**
 * Sets where a connected app's notices go, with a new signing secret shown this once.
 *
 * @param context The authorized guild and editor.
 * @param request The app and address.
 * @returns The secret, or why it wasn't set.
 */
export async function setPluginWebhook(
	{ guild, actor, config }: DashboardContext,
	{ appId, url }: RequestOutput<typeof rpcRequestPluginWebhookSet>
): Promise<ResponseInput<typeof rpcRequestPluginWebhookSet>> {
	const key = PluginManager.secretKey;

	if (!key)
		return {
			status: "refused",
			message: "This Repaint instance hasn't set the key webhook secrets are kept under."
		};

	if (
		!activePluginApps(config.data.detection, config.limit("plugin_apps")).some(
			app => app.id === appId
		)
	)
		return {
			status: "refused",
			message: "Connect the app and save before giving it an address."
		};

	const address = readWebhookAddress(url);

	if ("problem" in address) return { status: "refused", message: address.problem };

	const secret = newSigningSecret();
	const change = await PluginManager.store.setWebhook(
		guild.id,
		appId,
		{ url: address.url.href, secret: sealSecret(key, secret) },
		actor
	);

	AuditLog.record({
		guildId: guild.id,
		action: "plugin_webhook_set",
		actor: byModerator(actor),
		note: `${appId}, ${WEBHOOK_CHANGES[change]}`
	});

	return { status: "set", secret };
}

/**
 * Stops an app's notices.
 *
 * @param context The authorized guild and editor.
 * @param request The app.
 * @returns What happened.
 */
export async function removePluginWebhook(
	{ guild, actor }: DashboardContext,
	{ appId }: RequestOutput<typeof rpcRequestPluginWebhookRemove>
): Promise<ResponseInput<typeof rpcRequestPluginWebhookRemove>> {
	if (!(await PluginManager.store.removeWebhook(guild.id, appId)))
		return { done: false, message: "There was no address to remove." };

	AuditLog.record({
		guildId: guild.id,
		action: "plugin_webhook_removed",
		actor: byModerator(actor),
		note: appId
	});

	return { done: true, message: "Removed the address. Nothing more is sent to it." };
}

/**
 * Refuses a key request.
 *
 * @param message Why.
 * @returns The reply.
 */
function refused(message: string): DashboardPluginKeyReply {
	return { status: "refused", message };
}
