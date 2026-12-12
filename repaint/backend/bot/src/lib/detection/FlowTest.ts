import {
	DetectionConfig,
	DetectionConfigSchema,
	SignalKindRegistry,
	Simulation,
	StoredForSimulation,
	readSignalFacts,
	serverSignalKinds,
	simulateFlows
} from "@repaint/config";
import { DB } from "@repaint/database";
import { Kysely } from "kysely";
import { isAnswer } from "@lib/detection/Cases.js";

/**
 * The most stored signals a test reads, the newest first.
 */
export const MAX_TESTED_SIGNALS = 2_000;

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * The server a test runs for, with the limits of its plan.
 */
export interface FlowTestServer {
	/** The server. */
	readonly guildId: string;

	/** The most cases it can have open. */
	readonly openCaseLimit: number;

	/** The most flows that run. */
	readonly flowLimit: number;

	/** The most custom signals that count. */
	readonly customSignalLimit: number;

	/** The most plugin apps that count. */
	readonly pluginAppLimit: number;

	/** How many days it keeps signals. */
	readonly signalDays: number;
}

/**
 * What a test did.
 */
export type FlowTestResult =
	| { readonly status: "invalid"; readonly problem: string }
	| { readonly status: "ran"; readonly signals: number; readonly simulation: Simulation };

/**
 * Tests unsaved detection settings over a server's stored signals, the newest within retention,
 * in memory. It writes nothing, uses up no signal, and reads no content.
 *
 * @param database The database.
 * @param kinds The built-in signal kinds.
 * @param server The server and its limits.
 * @param draft The unsaved detection settings, as JSON.
 * @param now The time.
 * @returns What the flows would have done, or why the settings can't be tested.
 */
export async function testFlows(
	database: Kysely<DB>,
	kinds: SignalKindRegistry,
	server: FlowTestServer,
	draft: string,
	now: Date
): Promise<FlowTestResult> {
	const config = readDraft(draft);

	if (typeof config === "string") return { status: "invalid", problem: config };

	const rows = await database
		.selectFrom("DetectionSignal")
		.select([
			"id",
			"kind",
			"source",
			"confidence",
			"fallback",
			"subject_type",
			"subject_id",
			"member_id",
			"channel_id",
			"observed_at",
			"expires_at",
			"facts",
			"evidence"
		])
		.where("guild_id", "=", server.guildId)
		.where("observed_at", ">=", new Date(now.getTime() - server.signalDays * DAY_MS))
		.orderBy("observed_at", "desc")
		.orderBy("id", "desc")
		.limit(MAX_TESTED_SIGNALS)
		.execute();
	const signals: StoredForSimulation[] = rows.map(row => ({
		id: row.id,
		kind: row.kind,
		source: row.source,
		confidence: row.confidence,
		fallback: row.fallback,
		subject: { type: row.subject_type, id: row.subject_id },
		memberId: row.member_id,
		channelId: row.channel_id,
		observedAt: row.observed_at,
		expiresAt: row.expires_at,
		facts: readSignalFacts(row.facts),
		isAnswer: isAnswer(row.evidence)
	}));

	return {
		status: "ran",
		signals: signals.length,
		simulation: simulateFlows({
			config,
			flows: config.flows.slice(0, server.flowLimit),
			kinds: serverSignalKinds(
				kinds,
				config,
				server.customSignalLimit,
				server.pluginAppLimit
			),
			signals,
			openCaseLimit: server.openCaseLimit
		})
	};
}

/**
 * Reads unsaved detection settings.
 *
 * @param draft The settings, as JSON.
 * @returns The settings, or what keeps them from being read.
 */
function readDraft(draft: string): DetectionConfig | string {
	let value: unknown;

	try {
		value = JSON.parse(draft);
	} catch {
		return "The settings couldn't be read.";
	}

	const parsed = DetectionConfigSchema.safeParse(value);

	return parsed.success
		? parsed.data
		: (parsed.error.issues[0]?.message ?? "Fix the settings' problems before testing them.");
}
