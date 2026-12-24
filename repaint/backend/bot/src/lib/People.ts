import { DashboardPerson } from "@repaint/dashboard-contracts";
import { withinTime } from "@lib/detection/CaseBrowser.js";
import { captureError, isDiscordNotFoundError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";

/**
 * How long a name is held, in milliseconds.
 */
const NAME_HELD_MS = 30 * 60_000;

/**
 * How long a name that couldn't be read is left before asking again, in milliseconds.
 */
const FAILURE_HELD_MS = 60_000;

/**
 * The most names held at once.
 */
const MAX_HELD_NAMES = 20_000;

/**
 * How many names are asked for at once in a server. Discord answers a server's member requests one
 * at a time, so more would only hold up the access checks that wait in the same line.
 */
const NAMES_AT_ONCE = 2;

/**
 * The most names that wait to be asked for in a server.
 */
const MAX_WAITING_NAMES = 500;

/**
 * How long a request for names waits for them, in milliseconds. The dashboard asks again for those
 * that take longer.
 */
const NAMES_TIME_MS = 4_000;

/**
 * Names the people on the dashboard's pages. Discord keeps no record of someone who left, so naming
 * them takes asking it, and a moderator's pages are often full of people who were just removed. A
 * name is held for a while, apart for each server, and only in memory.
 */
export class PeopleNames {
	/**
	 * Each held name, by server and member, the oldest first. One still being read is held until
	 * it's known.
	 */
	private readonly _held = new Map<
		string,
		{ until: number; person: Promise<DashboardPerson> }
	>();

	/**
	 * How many names each server is asking for, and those that wait their turn.
	 */
	private readonly _lines = new Map<string, { running: number; waiting: (() => void)[] }>();

	/**
	 * Asks Discord for a name.
	 */
	private readonly _ask: (guildId: string, userId: string) => Promise<DashboardPerson>;

	/**
	 * @param ask Asks Discord for a name.
	 */
	public constructor(ask: (guildId: string, userId: string) => Promise<DashboardPerson>) {
		this._ask = ask;
	}

	/**
	 * Gets a member's names, asking for them where they aren't held.
	 *
	 * @param guildId The server.
	 * @param userId The member.
	 * @returns Their names, left out where Discord can't give them.
	 */
	public read(guildId: string, userId: string): Promise<DashboardPerson> {
		const key = `${guildId}:${userId}`;
		const held = this._held.get(key);

		if (held && held.until > Date.now()) return held.person;

		const unnamed: DashboardPerson = { id: userId, name: null, username: null };

		if ((this._lines.get(guildId)?.waiting.length ?? 0) >= MAX_WAITING_NAMES)
			return Promise.resolve(unnamed);

		const entry = { until: Infinity, person: Promise.resolve(unnamed) };

		entry.person = this._inTurn(guildId, () => this._ask(guildId, userId)).then(
			person => {
				entry.until = Date.now() + NAME_HELD_MS;
				return person;
			},
			(error: unknown) => {
				captureError(error, "Could not name a person on the dashboard.", {
					guild_id: guildId
				});
				entry.until = Date.now() + FAILURE_HELD_MS;
				return unnamed;
			}
		);
		this._held.delete(key);
		this._held.set(key, entry);

		const oldest = this._held.keys().next();

		if (this._held.size > MAX_HELD_NAMES && !oldest.done) this._held.delete(oldest.value);

		return entry.person;
	}

	/**
	 * Runs something once fewer than {@link NAMES_AT_ONCE} others run for the server.
	 *
	 * @param guildId The server.
	 * @param run What to run.
	 * @returns What it returned.
	 */
	private async _inTurn<Value>(guildId: string, run: () => Promise<Value>): Promise<Value> {
		const line = this._lines.get(guildId) ?? { running: 0, waiting: [] };

		this._lines.set(guildId, line);

		// Whoever finishes hands its place on, so the count stays the same.
		if (line.running < NAMES_AT_ONCE) line.running++;
		else await new Promise<void>(resolve => line.waiting.push(resolve));

		try {
			return await run();
		} finally {
			const next = line.waiting.shift();

			if (next) next();
			else if (--line.running === 0) this._lines.delete(guildId);
		}
	}
}

/**
 * The names every page shares.
 */
const names = new PeopleNames(askDiscord);

/**
 * Gets a member's or former member's names, from memory where they're known.
 *
 * @param guildId The server.
 * @param userId The user.
 * @returns Their names, left out where Discord can't give them.
 */
export function readPerson(guildId: string, userId: string): Promise<DashboardPerson> {
	// Kept current by the gateway, so it's newer than a held name.
	const member = client.state.members.get(`${guildId}:${userId}`);

	return member
		? Promise.resolve({
				id: userId,
				name: member.displayName,
				username: member.user.username
			})
		: names.read(guildId, userId);
}

/**
 * Names the people a page was sent without names for.
 *
 * @param guildId The server.
 * @param userIds The users.
 * @returns Those known in time. Someone Discord doesn't know is among them, without a name.
 */
export async function readPeople(
	guildId: string,
	userIds: readonly string[]
): Promise<readonly DashboardPerson[]> {
	const people = await Promise.all(
		userIds.map(id => withinTime(readPerson(guildId, id), NAMES_TIME_MS, null))
	);

	return people.filter(person => person !== null);
}

/**
 * Asks Discord for a member's names, or for the user's when they aren't in the server.
 *
 * @param guildId The server.
 * @param userId The user.
 * @returns Their names, left out when Discord has no such user.
 */
async function askDiscord(guildId: string, userId: string): Promise<DashboardPerson> {
	try {
		const member = await client.fetchGuildMember(guildId, userId).catch((error: unknown) => {
			if (isDiscordNotFoundError(error)) return null;
			throw error;
		});

		if (member)
			return { id: userId, name: member.displayName, username: member.user.username };

		const user = await client.fetchUser(userId);

		return { id: userId, name: user.displayName, username: user.username };
	} catch (error) {
		if (isDiscordNotFoundError(error)) return { id: userId, name: null, username: null };
		throw error;
	}
}
