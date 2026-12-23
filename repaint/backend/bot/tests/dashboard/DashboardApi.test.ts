import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "@root/Env.js";
import { testRuntime } from "../support/Runtime.js";
import { GUILD_ID, OWNER_ID, TestDiscord } from "../support/Discord.js";

const TOKEN = "t".repeat(32);
let base = "";
let stop: () => Promise<void>;

beforeAll(async () => {
	Object.assign(env, {
		DASHBOARD_API_TOKEN: TOKEN,
		DASHBOARD_API_PORT: 0,
		SHARD_COUNT: 1,
		DEVELOPER_IDS: [OWNER_ID]
	});
	testRuntime.client = new TestDiscord().client;

	// Loaded after the environment is set, since the module reads it when it loads.
	const api = await import("@root/DashboardApi.js");

	api.registerDashboardHandlers();
	base = `http://127.0.0.1:${await api.startDashboardApi()}`;
	stop = api.stopDashboardApi;
});

afterAll(() => stop());

/**
 * Calls the bot's API.
 */
function call(path: string, init: RequestInit = {}, token = TOKEN): Promise<Response> {
	return fetch(base + path, {
		...init,
		headers: { authorization: `Bearer ${token}`, ...init.headers }
	});
}

describe("the dashboard API", () => {
	it("refuses a wrong token", async () => {
		const response = await call("/guilds", { method: "POST", body: "{}" }, "x".repeat(32));

		expect(response.status).toBe(401);
	});

	it("lists only the guilds the bot has", async () => {
		const response = await call("/guilds", {
			method: "POST",
			body: JSON.stringify({ guildIds: [GUILD_ID, "100000000000000999"] })
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual([
			{ id: GUILD_ID, available: true, isFromV1: false }
		]);
	});

	it("rejects a request that fails its schema", async () => {
		const response = await call("/guilds", {
			method: "POST",
			body: JSON.stringify({ guildIds: "everything" })
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "BAD_REQUEST" });
	});

	it("rejects a body that isn't JSON", async () => {
		const response = await call("/guilds", { method: "POST", body: "{" });

		expect(response.status).toBe(400);
	});

	it("answers 404 for a path or method it doesn't have", async () => {
		expect((await call("/nothing")).status).toBe(404);
		expect((await call("/guilds")).status).toBe(404);
	});

	it("takes the user from the header, never from the body", async () => {
		const asOwner = await call("/account/developer-mode", {
			method: "POST",
			headers: { "x-repaint-user": OWNER_ID },
			body: JSON.stringify({ actor: "300000000000000999" })
		});
		const asSomeoneElse = await call("/account/developer-mode", {
			method: "POST",
			headers: { "x-repaint-user": "300000000000000999" },
			body: JSON.stringify({ actor: OWNER_ID })
		});

		expect(await asOwner.json()).toEqual({ isDeveloper: true, isOn: false });
		expect(await asSomeoneElse.json()).toEqual({ isDeveloper: false, isOn: false });
	});

	it("shows a handler's rejection with its message", async () => {
		const response = await call("/account/developer-mode", {
			method: "POST",
			headers: { "x-repaint-user": "300000000000000999" },
			body: JSON.stringify({ isOn: true })
		});

		expect(response.status).toBe(422);
		expect(await response.json()).toEqual({
			code: "REJECTED",
			message: "Only Repaint's developers can use developer mode."
		});
	});
});
