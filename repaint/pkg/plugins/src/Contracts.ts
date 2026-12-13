import { defineContract, snowflakeShard } from "@repaint/rpc/contract";
import { z } from "zod";

import type { PluginManifestAccepted, PluginMe, PluginRate } from "./Api.js";
import type { PluginCase, PluginCasePage } from "./Outcomes.js";
import type { PluginHeartbeat, PluginSignalsAccepted } from "./Signals.js";

/**
 * The namespace of the plugin calls. It's their own, so the public service's Redis user can be kept
 * from the dashboard's calls, which the bot trusts to say who is acting.
 *
 * @param applicationId The Discord application's ID.
 * @returns The namespace.
 */
export function pluginNamespace(applicationId: string): string {
	return `${applicationId}-plugins`;
}

/**
 * The service the bot answers plugin calls as.
 */
export const PLUGIN_SERVICE = "plugins";

/**
 * What every plugin call holds. The public API holds no database and decides nothing: it passes
 * each call to the process that has the server's shard, which checks the key every time.
 */
const PluginCallSchema = z.object({
	/** The server the key names. */
	guildId: z.string().regex(/^\d{17,20}$/),

	/** The key as sent. */
	key: z.string().max(128),

	/** Where the app called from, where the API knows. */
	ip: z.string().max(45).nullable()
});

/**
 * What every plugin call holds.
 */
export type PluginCallRequest = z.output<typeof PluginCallSchema>;

/**
 * The bot's answer to a plugin call.
 */
export type PluginReply<Body> =
	| { readonly status: "ok"; readonly rate: PluginRate; readonly body: Body }
	| {
			readonly status: "refused";
			readonly reason: "unauthorized" | "not_connected" | "rate_limited";
			readonly rate?: PluginRate;
	  };

/**
 * What became of a manifest.
 */
export type ManifestOutcome =
	| PluginManifestAccepted
	| { readonly declared: false; readonly problems: readonly string[] }
	| { readonly declared: false; readonly kind: string; readonly why: "older" | "changed" };

/**
 * What became of a batch of signals.
 */
export type SignalsOutcome = PluginSignalsAccepted | { readonly problems: readonly string[] };

/**
 * What the case calls answer.
 */
export type CasesOutcome = PluginCasePage | PluginCase | { readonly missing: true };

/**
 * Says who a key is, and the kinds its app declares in the server.
 */
export const rpcRequestPluginMe = defineContract({
	topic: `${PLUGIN_SERVICE}.me`,
	request: PluginCallSchema,
	response: z.custom<PluginReply<PluginMe>>(),
	route: snowflakeShard(request => request.guildId),
	timeout: 10_000
});

/**
 * Declares an app's kinds in a server.
 */
export const rpcRequestPluginManifest = defineContract({
	topic: `${PLUGIN_SERVICE}.manifest`,
	request: PluginCallSchema.extend({
		/** The manifest as sent. The bot knows the app, so it checks it. */
		manifest: z.unknown()
	}),
	response: z.custom<PluginReply<ManifestOutcome>>(),
	route: snowflakeShard(request => request.guildId),
	once: true,
	timeout: 10_000
});

/**
 * Takes a batch of signals and gaps.
 */
export const rpcRequestPluginSignals = defineContract({
	topic: `${PLUGIN_SERVICE}.signals`,
	request: PluginCallSchema.extend({
		/** The batch as sent. */
		batch: z.unknown()
	}),
	response: z.custom<PluginReply<SignalsOutcome>>(),
	route: snowflakeShard(request => request.guildId),
	once: true,
	timeout: 15_000
});

/**
 * Hears that an app is running.
 */
export const rpcRequestPluginHeartbeat = defineContract({
	topic: `${PLUGIN_SERVICE}.heartbeat`,
	request: PluginCallSchema,
	response: z.custom<PluginReply<PluginHeartbeat>>(),
	route: snowflakeShard(request => request.guildId),
	timeout: 10_000
});

/**
 * Lists the cases an app's signals are in, or reads one.
 */
export const rpcRequestPluginCases = defineContract({
	topic: `${PLUGIN_SERVICE}.cases`,
	request: PluginCallSchema.extend({
		/** A place in the list. */
		after: z
			.string()
			.regex(/^\d{1,13}\.\d{1,10}$/)
			.nullable(),

		/** One case's ID. */
		caseId: z.number().int().min(1).max(2_147_483_647).nullable()
	}),
	response: z.custom<PluginReply<CasesOutcome>>(),
	route: snowflakeShard(request => request.guildId),
	timeout: 10_000
});
