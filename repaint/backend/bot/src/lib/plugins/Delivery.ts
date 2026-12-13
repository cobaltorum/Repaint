import { lookup as resolve } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { DB } from "@repaint/database";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, signNotice } from "@repaint/plugins";
import { Kysely } from "kysely";

/**
 * How long a notice may take to be sent, in milliseconds.
 */
export const SEND_TIMEOUT_MS = 5_000;

/**
 * The longest webhook address.
 */
const MAX_ADDRESS_LENGTH = 500;

/**
 * IPv4 networks that aren't the public internet.
 */
const REFUSED_4 = new BlockList();

for (const [network, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4]
] as const)
	REFUSED_4.addSubnet(network, prefix, "ipv4");

/**
 * The global unicast IPv6 range.
 */
const GLOBAL_6 = new BlockList();

GLOBAL_6.addSubnet("2000::", 3, "ipv6");

/**
 * IPv6 networks within the global range that aren't plain public addresses.
 */
const REFUSED_6 = new BlockList();

// Teredo and other protocol assignments, documentation, and 6to4, which wraps an IPv4 address.
for (const [network, prefix] of [
	["2001::", 23],
	["2001:db8::", 32],
	["2002::", 16],
	["3fff::", 20]
] as const)
	REFUSED_6.addSubnet(network, prefix, "ipv6");

/**
 * A resolved address.
 */
export interface Resolved {
	/** The address. */
	readonly address: string;

	/** 4 or 6. */
	readonly family: number;
}

/**
 * Why a notice wasn't delivered, as a short code.
 */
export class DeliveryError extends Error {
	/**
	 * The code, such as "timeout" or "status_500".
	 */
	public readonly code: string;

	/**
	 * @param code The code.
	 */
	public constructor(code: string) {
		super(`The notice wasn't delivered: ${code}.`);
		this.name = "DeliveryError";
		this.code = code;
	}
}

/**
 * Checks whether an address is on the public internet.
 *
 * @param address The IP address.
 * @returns Whether it is.
 */
export function isPublicAddress(address: string): boolean {
	switch (isIP(address)) {
		case 4:
			return !REFUSED_4.check(address, "ipv4");
		case 6:
			return GLOBAL_6.check(address, "ipv6") && !REFUSED_6.check(address, "ipv6");
		default:
			return false;
	}
}

/**
 * Reads an address a moderator typed for a webhook: https on its usual port, on the public
 * internet, without names or passwords.
 *
 * @param typed The address.
 * @returns The address, or what's wrong with it.
 */
export function readWebhookAddress(typed: string): { url: URL } | { problem: string } {
	let url: URL;

	try {
		url = new URL(typed);
	} catch {
		return { problem: "That isn't a web address." };
	}

	if (typed.length > MAX_ADDRESS_LENGTH) return { problem: "That address is too long." };
	if (url.protocol !== "https:" || (url.port && url.port !== "443"))
		return { problem: "Use an https address, on its usual port." };
	if (url.username || url.password) return { problem: "Leave names and passwords out of it." };

	const host = bareHost(url.hostname);

	if (isIP(host) ? !isPublicAddress(host) : !host.includes(".") || host.endsWith(".localhost"))
		return { problem: "Use an address on the public internet." };

	return { url };
}

/**
 * Resolves an address's name, refusing one that leads anywhere but the public internet.
 *
 * @param url The address.
 * @param lookup Resolves a name to every address it has.
 * @returns The first address.
 * @throws {DeliveryError} Where any address isn't public.
 */
export async function publicAddressOf(
	url: URL,
	lookup: (hostname: string) => Promise<readonly Resolved[]> = hostname =>
		resolve(hostname, { all: true })
): Promise<Resolved> {
	const host = bareHost(url.hostname);
	const found = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host);
	const [first] = found;

	if (!first || !found.every(entry => isPublicAddress(entry.address)))
		throw new DeliveryError("not_public");

	return first;
}

/**
 * Posts a notice to the address checked when it's sent, so the name can't be answered differently
 * between the check and the request. The answer's body is never read.
 *
 * @param url The address.
 * @param headers The notice's headers.
 * @param body The body.
 * @returns A promise that resolves once the address answered with success.
 * @throws {DeliveryError} Where it didn't.
 */
export async function postNotice(
	url: URL,
	headers: Readonly<Record<string, string>>,
	body: string
): Promise<void> {
	const deadline = AbortSignal.timeout(SEND_TIMEOUT_MS);
	const target = await Promise.race([
		publicAddressOf(url),
		new Promise<never>((_, reject) =>
			deadline.addEventListener("abort", () => reject(new DeliveryError("timeout")))
		)
	]);
	const host = bareHost(url.hostname);

	await new Promise<void>((done, fail) => {
		const sent = request(
			{
				host: target.address,
				family: target.family,
				port: 443,
				path: `${url.pathname}${url.search}`,
				method: "POST",
				// The certificate is still checked for the name.
				...(isIP(host) ? {} : { servername: host }),
				headers: {
					...headers,
					Host: url.host,
					"Content-Type": "application/json",
					"Content-Length": String(Buffer.byteLength(body)),
					"User-Agent": "Repaint-Plugins"
				},
				signal: deadline,
				agent: false
			},
			response => {
				const status = response.statusCode ?? 0;

				response.destroy();

				if (status >= 200 && status < 300) done();
				else fail(new DeliveryError(`status_${status}`));
			}
		);

		sent.on("error", () =>
			fail(new DeliveryError(deadline.aborted ? "timeout" : "unreachable"))
		);
		sent.end(body);
	});
}

/**
 * Takes the brackets off an IPv6 host.
 *
 * @param hostname The host.
 * @returns The host.
 */
function bareHost(hostname: string): string {
	return hostname.replace(/^\[|\]$/g, "");
}

/**
 * A minute, in milliseconds.
 */
const MINUTE_MS = 60_000;

/**
 * An hour, in milliseconds.
 */
const HOUR_MS = 3_600_000;

/**
 * How long to wait after each failed attempt. Past the last, a notice is dropped.
 */
export const RETRY_AFTER_MS = [
	MINUTE_MS,
	5 * MINUTE_MS,
	30 * MINUTE_MS,
	2 * HOUR_MS,
	6 * HOUR_MS,
	24 * HOUR_MS
] as const;

/**
 * How long a notice is kept past its last retry, in milliseconds.
 */
export const NOTICE_KEPT_MS = 24 * HOUR_MS;

/**
 * How long a claimed notice is held from other instances.
 */
const LEASE_MS = 2 * MINUTE_MS;

/**
 * The most notices claimed in one tick.
 */
const BATCH = 100;

/**
 * The most notices one app's address takes in one tick.
 */
const PER_APP = 5;

/**
 * How many addresses are sent to at once.
 */
const AT_ONCE = 10;

/**
 * What delivery works with.
 */
export interface DeliveryDependencies {
	/** The database. */
	readonly database: Kysely<DB>;

	/** The current time. */
	now(): Date;

	/** The servers this process holds. */
	guilds(): readonly string[];

	/** Decrypts a webhook's signing secret. */
	open(sealed: string): string;

	/** Posts a notice. */
	post(url: URL, headers: Readonly<Record<string, string>>, body: string): Promise<void>;

	/** Reports an app's address failing, once until it succeeds again. */
	report(guildId: string, appId: string): void;

	/** Reports an unexpected error. */
	onError(error: unknown, guildId: string): void;
}

/**
 * A notice claimed to be sent.
 */
interface Claimed {
	/** The server. */
	readonly guild_id: string;

	/** The app. */
	readonly app_id: string;

	/** The notice. */
	readonly id: number;

	/** Its body. */
	readonly payload: unknown;

	/** How many times it was tried. */
	readonly attempts: number;
}

/**
 * Sends waiting notices to apps' webhooks, signed, retrying for about a day.
 */
export class PluginDelivery {
	/**
	 * What delivery works with.
	 */
	private readonly _dependencies: DeliveryDependencies;

	/**
	 * @param dependencies What delivery works with.
	 */
	public constructor(dependencies: DeliveryDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Drops notices past their time, and sends those due.
	 *
	 * @returns A promise that resolves once they're sent or put off.
	 */
	public async tick(): Promise<void> {
		const { database, now } = this._dependencies;
		const lastRetry = RETRY_AFTER_MS[RETRY_AFTER_MS.length - 1] ?? 0;

		await database
			.deleteFrom("PluginNotice")
			.where("created_at", "<=", new Date(now().getTime() - NOTICE_KEPT_MS - lastRetry))
			.execute();

		const lanes = new Map<string, Claimed[]>();

		for (const notice of await this._claim()) {
			const lane = `${notice.guild_id} ${notice.app_id}`;

			lanes.set(lane, [...(lanes.get(lane) ?? []), notice]);
		}

		// One app's notices go one after another, so a slow address holds up only its own.
		const waiting = [...lanes.values()];

		await Promise.all(
			Array.from({ length: Math.min(AT_ONCE, waiting.length) }, async () => {
				for (let lane = waiting.shift(); lane; lane = waiting.shift())
					for (const notice of lane)
						await this._send(notice).catch((error: unknown) =>
							this._dependencies.onError(error, notice.guild_id)
						);
			})
		);
	}

	/**
	 * Claims due notices of this process's servers, a few for each app.
	 *
	 * @returns The notices.
	 */
	private _claim(): Promise<Claimed[]> {
		const { database, now } = this._dependencies;
		const guilds = this._dependencies.guilds();

		if (!guilds.length) return Promise.resolve([]);

		return database.transaction().execute(async trx => {
			const due = await trx
				.selectFrom("PluginNotice")
				.select(["guild_id", "app_id", "id", "payload", "attempts"])
				.where("next_at", "<=", now())
				.where("guild_id", "in", [...guilds])
				.orderBy("next_at")
				.orderBy("id")
				.limit(BATCH * 5)
				.forUpdate()
				.skipLocked()
				.execute();
			const taken = new Map<string, number>();
			const claimed = due
				.filter(notice => {
					const lane = `${notice.guild_id} ${notice.app_id}`;
					const count = taken.get(lane) ?? 0;

					taken.set(lane, count + 1);

					return count < PER_APP;
				})
				.slice(0, BATCH);

			for (const notice of claimed)
				await trx
					.updateTable("PluginNotice")
					.set({ next_at: new Date(now().getTime() + LEASE_MS) })
					.where("guild_id", "=", notice.guild_id)
					.where("app_id", "=", notice.app_id)
					.where("id", "=", notice.id)
					.execute();

			return claimed;
		});
	}

	/**
	 * Sends one notice, and notes how it went.
	 *
	 * @param notice The notice.
	 * @returns A promise that resolves once it's sent, put off, or dropped.
	 */
	private async _send(notice: Claimed): Promise<void> {
		const { database, now } = this._dependencies;
		const webhook = await database
			.selectFrom("PluginWebhook")
			.selectAll()
			.where("guild_id", "=", notice.guild_id)
			.where("app_id", "=", notice.app_id)
			.executeTakeFirst();

		if (!webhook) return this._drop(notice);

		let failure: string | null = null;

		try {
			const address = readWebhookAddress(webhook.url);

			if ("problem" in address) throw new DeliveryError("not_public");

			const body = JSON.stringify(notice.payload);
			const timestamp = Math.floor(now().getTime() / 1_000);

			await this._dependencies.post(
				address.url,
				{
					[TIMESTAMP_HEADER]: String(timestamp),
					[SIGNATURE_HEADER]: signNotice(
						this._dependencies.open(webhook.secret),
						timestamp,
						body
					)
				},
				body
			);
		} catch (error) {
			if (error instanceof DeliveryError) failure = error.code;
			else {
				this._dependencies.onError(error, notice.guild_id);
				failure = "failed";
			}
		}

		const change = database
			.updateTable("PluginWebhook")
			.where("guild_id", "=", notice.guild_id)
			.where("app_id", "=", notice.app_id);

		if (failure === null) {
			await this._drop(notice);
			await change
				.set({
					delivered_at: now(),
					failed_at: null,
					failure: null,
					is_reported: false
				})
				.execute();
			return;
		}

		await change.set({ failed_at: now(), failure }).execute();

		// Said once until a delivery succeeds again.
		const first = await change
			.set({ is_reported: true })
			.where("is_reported", "=", false)
			.executeTakeFirst();

		if (first.numUpdatedRows > 0n) this._dependencies.report(notice.guild_id, notice.app_id);

		const wait = RETRY_AFTER_MS[notice.attempts];

		if (wait === undefined) return this._drop(notice);

		await database
			.updateTable("PluginNotice")
			.set({ attempts: notice.attempts + 1, next_at: new Date(now().getTime() + wait) })
			.where("guild_id", "=", notice.guild_id)
			.where("app_id", "=", notice.app_id)
			.where("id", "=", notice.id)
			.execute();
	}

	/**
	 * Drops a notice.
	 *
	 * @param notice The notice.
	 * @returns A promise that resolves once it's dropped.
	 */
	private async _drop(notice: Claimed): Promise<void> {
		await this._dependencies.database
			.deleteFrom("PluginNotice")
			.where("guild_id", "=", notice.guild_id)
			.where("app_id", "=", notice.app_id)
			.where("id", "=", notice.id)
			.execute();
	}
}
