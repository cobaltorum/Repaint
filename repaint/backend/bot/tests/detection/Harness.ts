import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
	DetectionConfigSchema,
	SignalInput,
	SignalKindDefinition,
	TierLimitKey,
	createSignalKindRegistry,
	tierLimit
} from "@repaint/config";
import { DB, DetectionSubjectType, SignalSource } from "@repaint/database";
import { Kysely } from "kysely";
import { PostgresJSDialect } from "kysely-postgres-js";
import postgres from "postgres";
import { z } from "zod";
import ActionQueue from "@lib/detection/ActionQueue.js";
import { DetectionMaintenance } from "@lib/detection/Maintenance.js";
import DetectionStore, { Observation } from "@lib/detection/DetectionStore.js";
import { DetectionDependencies, DetectionGuildContext } from "@lib/detection/Types.js";

/**
 * The PostgreSQL server the detection tests run against. Only TEST_DATABASE_URL is read, never
 * DATABASE_URL: point it at a server where the user may create databases, such as a throwaway
 * one. Each harness creates a database of its own there and drops it afterwards.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

if (!TEST_DATABASE_URL)
	console.warn(
		"Skipping the detection database tests: set TEST_DATABASE_URL to a PostgreSQL server where databases can be created."
	);

/**
 * How long creating or dropping a test database may take. A busy machine needs far longer than
 * the test runner's default.
 */
export const HOOK_TIMEOUT_MS = 120_000;

/**
 * An hour, in milliseconds.
 */
export const HOUR = 3_600_000;

/**
 * A day, in milliseconds.
 */
export const DAY = 24 * HOUR;

/** The server most tests use. */
export const GUILD_A = "100000000000000001";

/** A second server, to check that servers stay apart. */
export const GUILD_B = "100000000000000002";

/** The member signals are about by default. */
export const MEMBER_ID = "200000000000000001";

/** Another member. */
export const OTHER_MEMBER_ID = "200000000000000002";

/** The channel message signals are in. */
export const CHANNEL_ID = "400000000000000001";

/** The moderator who reviews cases. */
export const MODERATOR_ID = "500000000000000001";

/**
 * When every harness's clock starts.
 */
const START_TIME = new Date("2026-11-29T12:00:00.000Z").getTime();

/**
 * Every detection table, emptied between tests.
 */
const DETECTION_TABLES = [
	"DetectionSignal",
	"DetectionCase",
	"DetectionCaseSignal",
	"DetectionCaseEvent",
	"DetectionAction",
	"DetectionGap",
	"DetectionFlowDay",
	"DetectionKindDay",
	"GuildStorageUsage"
];

/**
 * Defines one of the test producer's kinds.
 *
 * @param kind The kind.
 * @param weight What it adds to a score.
 * @param source Who sends it.
 * @returns The definition.
 */
function testKind(
	kind: string,
	weight: number,
	source: SignalKindDefinition["source"] = SignalSource.Content
): SignalKindDefinition {
	return {
		kind,
		source,
		label: kind,
		subjects: [
			DetectionSubjectType.Member,
			DetectionSubjectType.Message,
			DetectionSubjectType.Channel,
			DetectionSubjectType.Server
		],
		weight,
		minConfidence: 0.3,
		expiresAfterMs: DAY,
		evidence: z.object({ note: z.string().optional() }),
		content: z.object({ text: z.string() })
	};
}

/**
 * The kinds the test producer sends.
 */
const KINDS = createSignalKindRegistry([
	testKind("test.content.strong", 100),
	testKind("test.content.weak", 40),
	testKind("test.content.other", 40),
	testKind("test.risk.pattern", 40, SignalSource.Risk)
]);

/**
 * Builds a signal from the test producer about a member.
 *
 * @param overrides What to change.
 * @returns The signal.
 */
export function memberSignal(overrides: Partial<SignalInput> = {}): SignalInput {
	return {
		kind: "test.content.strong",
		subject: { type: DetectionSubjectType.Member, id: MEMBER_ID },
		confidence: 0.9,
		...overrides
	};
}

/**
 * Builds a signal about one of a member's messages.
 *
 * @param messageId The message.
 * @param overrides What to change.
 * @returns The signal.
 */
export function messageSignal(
	messageId: string,
	overrides: Partial<SignalInput> = {}
): SignalInput {
	return memberSignal({
		subject: { type: DetectionSubjectType.Message, id: messageId },
		memberId: MEMBER_ID,
		channelId: CHANNEL_ID,
		content: { text: "flagged message text" },
		...overrides
	});
}

/**
 * Every action a level can list.
 */
export const ALL_ACTIONS = [
	{ type: "DeleteContent" },
	{ type: "Infraction", action: "Mute", duration: "1h" },
	{ type: "Notify" },
	{ type: "Log" }
];

/**
 * Builds a flow listening to the test producer.
 *
 * @param overrides What to change.
 * @returns The flow, as a server's settings hold it.
 */
export function testFlow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "main",
		name: "Main",
		listens: { sources: [SignalSource.Content, SignalSource.Risk] },
		...overrides
	};
}

/**
 * A flow that acts without review.
 */
export const AUTONOMOUS_FLOW = testFlow({
	levels: [{ min_score: 100, review: "automatic", steps: ALL_ACTIONS }]
});

/**
 * A flow that waits for a moderator.
 */
export const REVIEWED_FLOW = testFlow({
	levels: [{ min_score: 100, review: "manual", steps: ALL_ACTIONS }]
});

/**
 * How a test's server is set up.
 */
export interface ServerSetup {
	/** Whether detection is on. Defaults to true. */
	readonly enabled?: boolean;

	/** The server's flows. Defaults to one reviewed flow. */
	readonly flows?: readonly Record<string, unknown>[];

	/** The server's custom signals. */
	readonly customSignals?: readonly Record<string, unknown>[];

	/** The server's signal kind settings. */
	readonly signals?: Record<string, unknown>;

	/** Limits to change from the free tier's. */
	readonly limits?: Partial<Record<TierLimitKey, number>>;
}

/**
 * A database of its own with detection on top, and a clock tests move by hand.
 */
export interface Harness {
	/** The test database. */
	readonly database: Kysely<DB>;

	/** The detection store. */
	readonly store: DetectionStore;

	/** The action queue. */
	readonly queue: ActionQueue;

	/** The maintenance pass. */
	readonly maintenance: DetectionMaintenance;

	/**
	 * Builds a second store on its own connection, as another bot worker would have.
	 *
	 * @returns The store.
	 */
	otherWorker(): DetectionStore;

	/**
	 * Reads the clock.
	 *
	 * @returns The current time.
	 */
	now(): Date;

	/**
	 * Moves the clock forward.
	 *
	 * @param ms How far.
	 */
	advance(ms: number): void;

	/**
	 * Builds a server's context. Limits default to the free tier's.
	 *
	 * @param guildId The server.
	 * @param setup How it's set up.
	 * @returns The context.
	 */
	server(guildId: string, setup?: ServerSetup): DetectionGuildContext;

	/**
	 * Submits what the test producer observed.
	 *
	 * @param context The server.
	 * @param observation The signals and gaps.
	 * @param store The store to submit to, the harness's own by default.
	 * @returns What storing it did.
	 */
	submit(
		context: DetectionGuildContext,
		observation: Observation,
		store?: DetectionStore
	): ReturnType<DetectionStore["submit"]>;

	/**
	 * Empties every detection table.
	 *
	 * @returns A promise that resolves once they're empty.
	 */
	reset(): Promise<void>;

	/**
	 * Closes every connection and drops the database.
	 *
	 * @returns A promise that resolves once it's dropped.
	 */
	close(): Promise<void>;
}

/**
 * Builds the schema's SQL without connecting to any database.
 *
 * @returns The statements.
 */
function schemaStatements(): string {
	const result = Bun.spawnSync(
		[
			process.execPath,
			"x",
			"prisma",
			"migrate",
			"diff",
			"--from-empty",
			"--to-schema",
			"prisma/schema.prisma",
			"--script"
		],
		{
			cwd: fileURLToPath(new URL("../../../../pkg/database", import.meta.url)),
			// The Prisma config requires a URL. This one leads nowhere: diffing from empty never
			// connects.
			env: {
				...process.env,
				DATABASE_URL: "postgresql://unused:unused@127.0.0.1:1/unused"
			}
		}
	);

	if (result.exitCode !== 0)
		throw new Error(`Could not build the schema: ${result.stderr.toString()}`);

	return result.stdout.toString();
}

/**
 * Creates a test database with the schema, and detection on top of it.
 *
 * @returns The harness.
 */
export async function createHarness(): Promise<Harness> {
	const adminUrl = TEST_DATABASE_URL!;
	const name = `repaint_test_${randomUUID().replaceAll("-", "")}`;
	const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });

	await admin.unsafe(`CREATE DATABASE ${name}`);

	const url = new URL(adminUrl);
	url.pathname = `/${name}`;

	const connections: postgres.Sql[] = [];
	const connect = (): Kysely<DB> => {
		const connection = postgres(url.href, { onnotice: () => undefined });
		connections.push(connection);

		return new Kysely<DB>({ dialect: new PostgresJSDialect({ postgres: connection }) });
	};
	const database = connect();

	// A fresh database already has the public schema the script would create.
	await connections[0]!.unsafe(
		schemaStatements().replace('CREATE SCHEMA IF NOT EXISTS "public";', "")
	);

	let now = START_TIME;
	let nextId = 1_000_000_000_000_000_000n;
	const dependencies = (client: Kysely<DB>): DetectionDependencies => ({
		database: client,
		kinds: KINDS,
		createId: () => String(nextId++),
		now: () => new Date(now)
	});
	const store = new DetectionStore(dependencies(database));

	return {
		database,
		store,
		queue: new ActionQueue(dependencies(database)),
		maintenance: new DetectionMaintenance(dependencies(database)),
		otherWorker: () => new DetectionStore(dependencies(connect())),
		now: () => new Date(now),
		advance: ms => {
			now += ms;
		},
		server: (guildId, setup = {}) => ({
			guildId,
			config: DetectionConfigSchema.parse({
				enabled: setup.enabled ?? true,
				content_analysis: { custom_signals: setup.customSignals ?? [] },
				flows: setup.flows ?? [REVIEWED_FLOW],
				signals: setup.signals ?? {}
			}),
			limit: key => setup.limits?.[key] ?? tierLimit(key, 0)
		}),
		submit: (context, observation, worker = store) =>
			worker.submit(context, { source: SignalSource.Content }, observation),
		reset: async () => {
			await connections[0]!.unsafe(
				`TRUNCATE ${DETECTION_TABLES.map(table => `"${table}"`).join(", ")}`
			);
		},
		close: async () => {
			await Promise.all(connections.map(connection => connection.end()));
			await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
			await admin.end();
		}
	};
}
