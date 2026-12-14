import { randomBytes } from "node:crypto";
import { DetectionConfigSchema } from "@repaint/config";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { PluginGate, PluginGateDependencies, PluginServer } from "@lib/plugins/Gate.js";
import { MAX_KEYS, PluginStore } from "@lib/plugins/Store.js";
import {
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	TestDatabase,
	createTestDatabase
} from "../support/Database.js";

const GUILD_ID = "100000000000000001";
const OTHER_GUILD_ID = "100000000000000002";
const APP_ID = "own.watcher";
const MODERATOR_ID = "400000000000000001";
const MINUTE_MS = 60_000;

let database: TestDatabase;
let now: number;
let store: PluginStore;
let counters: Map<string, number>;
let server: PluginServer;
let report: ReturnType<typeof vi.fn<PluginGateDependencies["report"]>>;
let gate: PluginGate;

/**
 * Issues a key for the app.
 *
 * @param requestsPerMinute The key's own limit, if any.
 * @param guildId The server it's for.
 * @returns The key.
 */
async function issue(requestsPerMinute: number | null = null, guildId = GUILD_ID) {
	const issued = await store.createKey(
		guildId,
		APP_ID,
		{ name: "Main", kinds: [], requestsPerMinute },
		MODERATOR_ID
	);
	if (issued.status !== "issued") throw new Error(`No key was issued: ${issued.status}.`);

	return issued;
}

/**
 * Calls the API with a key.
 *
 * @param key The key.
 * @param guildId The server the call names.
 * @returns Whether it was let in.
 */
function call(key: string, guildId = GUILD_ID) {
	return gate.admit({ key, guildId, ip: "203.0.113.7" });
}

describe.skipIf(!TEST_DATABASE_URL)("plugin keys", () => {
	beforeAll(async () => {
		database = await createTestDatabase();
	}, HOOK_TIMEOUT_MS);

	afterAll(async () => {
		await database?.close();
	}, HOOK_TIMEOUT_MS);

	beforeEach(async () => {
		await database.empty();

		now = Date.UTC(2026, 0, 1, 12, 0, 30);
		counters = new Map();
		store = new PluginStore({
			database: database.database,
			now: () => new Date(now),
			random: randomBytes
		});
		server = {
			detection: true,
			plugins: DetectionConfigSchema.parse({
				plugins: { apps: [{ id: APP_ID, name: "Watcher" }] }
			}).plugins,
			appLimit: 1,
			requestLimit: 10
		};
		report = vi.fn<PluginGateDependencies["report"]>();
		gate = new PluginGate({
			store,
			server: async guildId => (guildId === GUILD_ID ? server : null),
			registered: () => new Set(),
			// Counts calls per name, as the bot's Redis counter does.
			count: async name => {
				const count = (counters.get(name) ?? 0) + 1;
				counters.set(name, count);
				return count;
			},
			graceMs: () => 0,
			submit: async () => ({ signals: [], rejectedGaps: 0 }),
			cases: { list: async () => ({ cases: [], next: null }), read: async () => null },
			report,
			now: () => now
		});
	});

	describe("who gets in", () => {
		test("a working key for the server it names", async () => {
			const { key } = await issue();

			expect((await call(key)).status).toBe("ok");
		});

		test("not a key with a wrong secret", async () => {
			const { key } = await issue();
			const forged = key.slice(0, -4) + (key.endsWith("aaaa") ? "bbbb" : "aaaa");

			expect(await call(forged)).toEqual({ status: "refused", reason: "unauthorized" });
		});

		test("not a key used for another server", async () => {
			const { key } = await issue();

			expect((await call(key, OTHER_GUILD_ID)).status).toBe("refused");
		});

		test("not a revoked key, and its owner is told", async () => {
			const { key, keyId } = await issue();
			await store.revokeKey(GUILD_ID, keyId);

			expect((await call(key)).status).toBe("refused");
			expect(report).toHaveBeenCalledWith(GUILD_ID, "plugin_key_dead", expect.any(String));
		});

		test("not the old key once its rotation overlap ends", async () => {
			const { key, keyId } = await issue();
			const rotated = await store.rotateKey(GUILD_ID, keyId, MINUTE_MS, MODERATOR_ID);
			if (rotated.status !== "issued") throw new Error("The key wasn't rotated.");

			expect((await call(key)).status).toBe("ok");

			now += MINUTE_MS;
			expect((await call(key)).status).toBe("refused");
			expect((await call(rotated.key)).status).toBe("ok");
		});

		test("not an app the server disconnected", async () => {
			const { key } = await issue();
			server = { ...server, plugins: { ...server.plugins, apps: [] } };

			expect(await call(key)).toEqual({ status: "refused", reason: "not_connected" });
		});

		test("not garbage", async () => {
			expect((await call("")).status).toBe("refused");
			expect((await call("tk1.nonsense")).status).toBe("refused");
		});
	});

	test(`an app holds at most ${MAX_KEYS} keys`, async () => {
		for (let count = 0; count < MAX_KEYS; count++) await issue();

		expect(
			(
				await store.createKey(
					GUILD_ID,
					APP_ID,
					{ name: "Extra", kinds: [], requestsPerMinute: null },
					MODERATOR_ID
				)
			).status
		).toBe("too_many");
	});

	test("keys are stored hashed, never as given out", async () => {
		const { key } = await issue();
		const rows = await database.database.selectFrom("PluginKey").selectAll().execute();

		expect(JSON.stringify(rows)).not.toContain(key.split(".").at(-1));
	});

	describe("rate limits", () => {
		test("a key's own limit", async () => {
			const { key } = await issue(2);

			expect((await call(key)).status).toBe("ok");
			expect((await call(key)).status).toBe("ok");
			expect(await call(key)).toMatchObject({ status: "refused", reason: "rate_limited" });
			expect(report).toHaveBeenCalledWith(
				GUILD_ID,
				"plugin_rate_limited",
				expect.any(String)
			);
		});

		test("a key can't raise itself above the server's limit", async () => {
			const { key } = await issue(1_000);
			const results = [];

			for (let count = 0; count < server.requestLimit + 1; count++)
				results.push((await call(key)).status);

			expect(results.filter(status => status === "ok")).toHaveLength(server.requestLimit);
		});

		test("the server's limit is shared by all its keys", async () => {
			const first = await issue(8);
			const second = await issue(8);

			for (let count = 0; count < 8; count++) await call(first.key);

			expect((await call(second.key)).status).toBe("ok");
			expect((await call(second.key)).status).toBe("ok");
			expect((await call(second.key)).status).toBe("refused");
		});

		test("limits reset each minute", async () => {
			const { key } = await issue(1);

			await call(key);
			expect((await call(key)).status).toBe("refused");

			now += MINUTE_MS;
			expect((await call(key)).status).toBe("ok");
		});
	});
});
