import { AccountSurface } from "@repaint/config";
import { DetectionProfileSweep } from "@repaint/database";
import {
	AccountHasher,
	ProfileValues,
	hashProfile,
	Refusal,
	ProfileStore
} from "@lib/detection/Profiles.js";
import { DetectionGuildContext } from "@lib/detection/Types.js";

/**
 * How much work runs and waits at once.
 */
export interface TurnLimits {
	/** The most running at once. */
	readonly running: number;

	/** The most waiting. */
	readonly waiting: number;
}

/**
 * Runs work one at a time for each key, a bounded number at once, with what's waiting for a key
 * joined into one piece of work, so a member changing their profile again while it's read is
 * read once more, not once a change.
 */
export class Turns<Item> {
	/**
	 * What waits, by key.
	 */
	private readonly _waiting = new Map<string, Item>();

	/**
	 * The keys running.
	 */
	private readonly _running = new Set<string>();

	/**
	 * Those waiting for everything to finish.
	 */
	private readonly _settled: (() => void)[] = [];

	/**
	 * How much runs and waits.
	 */
	private readonly _limits: TurnLimits;

	/**
	 * Joins what waits with something newer for the same key.
	 */
	private readonly _join: (waiting: Item, newer: Item) => Item;

	/**
	 * The work.
	 */
	private readonly _work: (item: Item) => Promise<unknown>;

	/**
	 * Hears of failed work.
	 */
	private readonly _onError: (error: unknown, item: Item) => void;

	/**
	 * @param limits How much runs and waits.
	 * @param join Joins what waits with something newer for the same key.
	 * @param work The work.
	 * @param onError Hears of failed work.
	 */
	public constructor(
		limits: TurnLimits,
		join: (waiting: Item, newer: Item) => Item,
		work: (item: Item) => Promise<unknown>,
		onError: (error: unknown, item: Item) => void
	) {
		this._limits = limits;
		this._join = join;
		this._work = work;
		this._onError = onError;
	}

	/**
	 * How much runs and waits now.
	 */
	public get size(): { running: number; waiting: number } {
		return { running: this._running.size, waiting: this._waiting.size };
	}

	/**
	 * Adds work for a key.
	 *
	 * @param key The key.
	 * @param item The work.
	 * @returns Whether there was room for it.
	 */
	public add(key: string, item: Item): boolean {
		const waiting = this._waiting.get(key);

		if (waiting === undefined && this._waiting.size >= this._limits.waiting) return false;

		this._waiting.set(key, waiting === undefined ? item : this._join(waiting, item));
		this._start();

		return true;
	}

	/**
	 * Takes everything waiting, as when stopping.
	 *
	 * @returns What waited.
	 */
	public drain(): Item[] {
		const waiting = [...this._waiting.values()];

		this._waiting.clear();

		return waiting;
	}

	/**
	 * Waits for everything running and waiting to finish.
	 *
	 * @returns A promise that resolves once it has.
	 */
	public settled(): Promise<void> {
		if (!this._running.size && !this._waiting.size) return Promise.resolve();

		return new Promise(resolve => this._settled.push(resolve));
	}

	/**
	 * Starts what may run.
	 */
	private _start(): void {
		for (const [key, item] of this._waiting) {
			if (this._running.size >= this._limits.running) break;
			if (this._running.has(key)) continue;

			this._waiting.delete(key);
			this._running.add(key);

			void Promise.resolve()
				.then(() => this._work(item))
				.catch((error: unknown) => this._onError(error, item))
				.finally(() => this._finish(key));
		}
	}

	/**
	 * Notes work finished, and starts more.
	 *
	 * @param key The key that finished.
	 */
	private _finish(key: string): void {
		this._running.delete(key);
		this._start();

		if (!this._running.size && !this._waiting.size)
			for (const resolve of this._settled.splice(0)) resolve();
	}
}

/**
 * The most banners waiting to be fetched for one server.
 */
export const MAX_WAITING_BANNERS = 1_000;

/**
 * A member whose banner is to be fetched.
 */
export interface BannerFetch {
	/** The server. */
	readonly guildId: string;

	/** The member. */
	readonly memberId: string;

	/** Whether they just joined. */
	readonly isJoin: boolean;

	/** Their roles. */
	readonly roles: readonly string[];
}

/**
 * The banners waiting to be fetched, taken from each server in turn so one busy server doesn't
 * hold up the rest. A member waits once, a join kept as one.
 */
export class BannerQueue {
	/**
	 * Each server's members waiting.
	 */
	private readonly _servers = new Map<string, Map<string, BannerFetch>>();

	/**
	 * Whether nothing waits.
	 */
	public get isEmpty(): boolean {
		return this._servers.size === 0;
	}

	/**
	 * Adds a member.
	 *
	 * @param fetch The member.
	 * @returns Whether there was room.
	 */
	public add(fetch: BannerFetch): boolean {
		const waiting = this._servers.get(fetch.guildId) ?? new Map<string, BannerFetch>();
		const held = waiting.get(fetch.memberId);

		if (!held && waiting.size >= MAX_WAITING_BANNERS) return false;

		waiting.set(fetch.memberId, { ...fetch, isJoin: fetch.isJoin || held?.isJoin === true });
		this._servers.set(fetch.guildId, waiting);

		return true;
	}

	/**
	 * Takes the next member, from the first server not held back.
	 *
	 * @param isHeld Checks whether a server is held back.
	 * @returns The member, or null.
	 */
	public next(isHeld: (guildId: string) => boolean): BannerFetch | null {
		for (const [guildId, waiting] of this._servers) {
			if (isHeld(guildId)) continue;

			const first = waiting.entries().next();

			this._servers.delete(guildId);

			if (first.done) continue;

			const [memberId, fetch] = first.value;

			waiting.delete(memberId);

			// To the back of the line, while it still has anyone.
			if (waiting.size) this._servers.set(guildId, waiting);

			return fetch;
		}

		return null;
	}
}

/**
 * The text surfaces, with how a request to Jev names each.
 */
const TEXT_SURFACES: readonly (readonly [AccountSurface, string])[] = [
	["username", "Username"],
	["display_name", "Display name"],
	["nickname", "Nickname"],
	["server_tag", "Server tag"],
	["custom_status", "Custom status"]
];

/**
 * Where Discord hosts pictures.
 */
const CDN = "https://cdn.discordapp.com";

/**
 * A surface's value that changed.
 */
export interface ChangedValue {
	/** The surface. */
	readonly surface: AccountSurface;

	/** The value's keyed hash. */
	readonly hash: string;
}

/**
 * A text surface that changed.
 */
export interface ChangedText extends ChangedValue {
	/** How a request names it. */
	readonly label: string;

	/** Its value, as written. */
	readonly value: string;
}

/**
 * A picture that changed.
 */
export interface ChangedPicture extends ChangedValue {
	/** Where Discord hosts it. */
	readonly url: string;
}

/**
 * What one request reads of a profile.
 */
export interface AccountReading {
	/** The surfaces in it. */
	readonly surfaces: AccountSurface[];

	/** Each value's keyed hash, kept as withheld should the request be. */
	readonly values: string[];

	/** The keyed hash of the whole, so the same reading counts once. */
	readonly key: string;
}

/**
 * A member's changed names and tag, as one request to Jev.
 */
export interface AccountText extends AccountReading {
	/** The text sent. */
	readonly text: string;
}

/**
 * A member's changed pictures, as one request.
 */
export interface AccountPictures extends AccountReading {
	/** Where Discord hosts each. */
	readonly urls: string[];

	/** How many changed past the most read. */
	readonly unread: number;
}

/**
 * What changed of a profile.
 */
interface Changed {
	/** The server. */
	readonly guildId: string;

	/** The surfaces that changed. */
	readonly surfaces: readonly AccountSurface[];

	/** The profile's values. */
	readonly values: ProfileValues;

	/** The hasher. */
	readonly hasher: AccountHasher;
}

/**
 * Lists the text surfaces that changed, with their values as written: a tag's text without its
 * badge.
 *
 * @param data What changed.
 * @returns The changed text.
 */
export function changedText(data: Changed): ChangedText[] {
	return TEXT_SURFACES.flatMap(([surface, label]) => {
		const raw = data.surfaces.includes(surface) ? data.values[surface] : undefined;
		const value = raw ? written(surface, raw) : "";

		return value
			? [{ surface, label, value, hash: data.hasher.hash(data.guildId, value) }]
			: [];
	});
}

/**
 * Lists the pictures that changed: avatars, decorations, banners, and a tag's badge.
 *
 * @param data What changed, and whose profile it is.
 * @returns The changed pictures.
 */
export function changedPictures(data: Changed & { readonly memberId: string }): ChangedPicture[] {
	return data.surfaces.flatMap(surface => {
		const value = data.values[surface];

		return value
			? hosted(surface, value, data.guildId, data.memberId).map(picture => ({
					surface,
					url: picture.url,
					hash: data.hasher.hash(data.guildId, `image:${picture.id}`)
				}))
			: [];
	});
}

/**
 * Joins changed text into one request.
 *
 * @param guildId The server.
 * @param hasher The hasher.
 * @param changed The changed text.
 * @returns The request, or null when nothing changed.
 */
export function accountText(
	guildId: string,
	hasher: AccountHasher,
	changed: readonly ChangedText[]
): AccountText | null {
	if (!changed.length) return null;

	const text = changed.map(entry => `${entry.label}: ${entry.value}`).join("\n");

	return { text, ...reading(guildId, hasher, changed, text) };
}

/**
 * Joins changed pictures into one request, up to the most read.
 *
 * @param guildId The server.
 * @param hasher The hasher.
 * @param changed The changed pictures.
 * @param most The most read.
 * @returns The request, or null when nothing changed.
 */
export function accountPictures(
	guildId: string,
	hasher: AccountHasher,
	changed: readonly ChangedPicture[],
	most: number
): AccountPictures | null {
	if (!changed.length) return null;

	const read = changed.slice(0, most);
	const whole = `images:${read
		.map(entry => entry.hash)
		.sort()
		.join(",")}`;

	return {
		urls: read.map(entry => entry.url),
		unread: changed.length - read.length,
		...reading(guildId, hasher, read, whole)
	};
}

/**
 * Says what a request reads.
 *
 * @param guildId The server.
 * @param hasher The hasher.
 * @param changed What it reads.
 * @param whole The whole of it, keyed so the same reading counts once.
 * @returns The reading.
 */
function reading(
	guildId: string,
	hasher: AccountHasher,
	changed: readonly ChangedValue[],
	whole: string
): AccountReading {
	return {
		surfaces: [...new Set(changed.map(entry => entry.surface))],
		values: changed.map(entry => entry.hash),
		key: hasher.hash(guildId, whole)
	};
}

/**
 * Gets a value as written: a tag's text, without its badge and server.
 *
 * @param surface The surface.
 * @param value The value.
 * @returns The value as written.
 */
function written(surface: AccountSurface, value: string): string {
	if (surface === "server_tag") return value.split("\n")[0] ?? "";

	if (surface === "custom_status") {
		const [text, name, id] = value.split("\n");

		return [id ? `:${name ?? ""}:` : name, text].filter(Boolean).join(" ");
	}

	return value;
}

/**
 * Names a picture file of Discord's, animated or not, at a size worth reading.
 *
 * @param hash The picture's hash.
 * @returns The file's name.
 */
function file(hash: string): string {
	return `${hash}.${hash.startsWith("a_") ? "gif" : "png"}?size=1024`;
}

/**
 * Finds where Discord hosts a surface's pictures.
 *
 * @param surface The surface.
 * @param value Its value.
 * @param guildId The server.
 * @param memberId The member.
 * @returns Each picture's ID and URL.
 */
function hosted(
	surface: AccountSurface,
	value: string,
	guildId: string,
	memberId: string
): { id: string; url: string }[] {
	switch (surface) {
		case "avatar":
			return [{ id: value, url: `${CDN}/avatars/${memberId}/${file(value)}` }];
		case "server_avatar":
			return [
				{
					id: value,
					url: `${CDN}/guilds/${guildId}/users/${memberId}/avatars/${file(value)}`
				}
			];
		case "banner":
			return [{ id: value, url: `${CDN}/banners/${memberId}/${file(value)}` }];
		case "server_banner":
			return [
				{
					id: value,
					url: `${CDN}/guilds/${guildId}/users/${memberId}/banners/${file(value)}`
				}
			];
		case "avatar_decoration":
			return value.split(",").map(asset => ({
				id: asset,
				url: `${CDN}/avatar-decoration-presets/${asset}.png`
			}));
		case "server_tag": {
			const [, badge, tagGuild] = value.split("\n");

			return badge && tagGuild
				? [{ id: badge, url: `${CDN}/guild-tag-badges/${tagGuild}/${badge}.png` }]
				: [];
		}
		case "custom_status": {
			const [, , id, moves] = value.split("\n");

			return id
				? [{ id, url: `${CDN}/emojis/${id}.${moves ? "gif" : "png"}?size=128` }]
				: [];
		}
		default:
			return [];
	}
}

/**
 * How many members one read of the member list takes.
 */
export const MEMBER_PAGE = 1_000;

/**
 * A member as the member list shows them.
 */
export interface ListedMember {
	/** The member. */
	readonly id: string;

	/** Whether they're a bot, which isn't read. */
	readonly isBot: boolean;

	/** Their profile's values. */
	readonly values: ProfileValues;
}

/**
 * What reading a server's member list works with.
 */
export interface SweepDependencies {
	/** The fingerprints. */
	readonly store: ProfileStore;

	/** The hasher. */
	readonly hasher: AccountHasher;

	/**
	 * Reads a page of a server's members.
	 *
	 * @param guildId The server.
	 * @param after The last member read.
	 * @returns The members.
	 */
	listMembers(guildId: string, after: string): Promise<ListedMember[]>;

	/**
	 * Takes one of the instance's Discord requests for account content.
	 *
	 * @returns Whether one was free.
	 */
	takeRequest(): Promise<boolean>;

	/**
	 * Checks whether a server should wait, as during a join wave.
	 *
	 * @param guildId The server.
	 * @returns Whether it should.
	 */
	isBusy(guildId: string): boolean;

	/**
	 * Reads the clock.
	 *
	 * @returns The time.
	 */
	now(): Date;
}

/**
 * How one step of reading went: a page read, waiting its turn, or done.
 */
export interface SweepStep {
	/** Where reading stands. */
	readonly state: "read" | "waiting" | "done";

	/** Why fingerprints weren't kept, if they weren't. */
	readonly refusal?: Refusal;
}

/**
 * Checks whether a server's member list needs reading for the surfaces it has on.
 *
 * @param kept The server's sweep, if any.
 * @param surfaces The surfaces on.
 * @param keyId The key.
 * @returns Whether it does.
 */
export function needsReading(
	kept: DetectionProfileSweep | undefined,
	surfaces: readonly string[],
	keyId: string
): boolean {
	if (!kept || kept.key_id !== keyId || kept.reading.length) return true;

	return !isSame(kept.taken, surfaces);
}

/**
 * Takes every member's fingerprint when a surface is switched on, a page at a time, so their
 * first change is noticed. Nothing is scanned or sent anywhere by this.
 */
export class ProfileSweep {
	/**
	 * What reading works with.
	 */
	private readonly _dependencies: SweepDependencies;

	/**
	 * @param dependencies What reading works with.
	 */
	public constructor(dependencies: SweepDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Reads the next page of a server's members, where its surfaces need it.
	 *
	 * @param context The server's settings and limits.
	 * @param surfaces The surfaces on.
	 * @returns How it went.
	 */
	public async step(
		context: DetectionGuildContext,
		surfaces: readonly AccountSurface[]
	): Promise<SweepStep> {
		const { store, hasher } = this._dependencies;
		const { guildId } = context;
		const [kept] = await store.sweeps([guildId]);
		const sweep = await this._plan(guildId, surfaces, kept);

		if (!sweep) return { state: "done" };

		if (this._dependencies.isBusy(guildId) || !(await this._dependencies.takeRequest()))
			return { state: "waiting" };

		const members = await this._dependencies.listMembers(guildId, sweep.cursor);
		const reading = surfaces.filter(surface => sweep.reading.includes(surface));
		const fingerprints = members
			.filter(member => !member.isBot)
			.map(member => ({
				memberId: member.id,
				hashes: hashProfile(hasher, guildId, member.values, reading)
			}));
		// What a member's own events wrote meanwhile is newer than the list.
		const refusal = fingerprints.length
			? await store.write(context, hasher.keyId, fingerprints, (held, listed) => ({
					...listed,
					...held
				}))
			: null;
		const isLast = members.length < MEMBER_PAGE || refusal !== null;

		await store.saveSweep({
			...sweep,
			cursor: members.at(-1)?.id ?? sweep.cursor,
			...(isLast && {
				taken: [...sweep.taken, ...reading],
				reading: [],
				finished_at: this._dependencies.now()
			})
		});

		return { state: isLast ? "done" : "read", ...(refusal && { refusal }) };
	}

	/**
	 * Works out what's left to read. A surface switched off is dropped from every fingerprint, so
	 * switched on again it's read afresh, not compared with what it held.
	 *
	 * @param guildId The server.
	 * @param surfaces The surfaces on.
	 * @param kept The server's sweep, if any.
	 * @returns The sweep to read, or null when nothing's left.
	 */
	private async _plan(
		guildId: string,
		surfaces: readonly AccountSurface[],
		kept: DetectionProfileSweep | undefined
	): Promise<DetectionProfileSweep | null> {
		const { store, hasher } = this._dependencies;
		const known = kept?.key_id === hasher.keyId ? kept : undefined;
		const on: readonly string[] = surfaces;
		const held = new Set([...(known?.taken ?? []), ...(known?.reading ?? [])]);
		const dropped = [...held].filter(surface => !on.includes(surface));
		const taken = (known?.taken ?? []).filter(surface => on.includes(surface));

		// A member list holds no custom statuses, so there are none to read for that surface.
		if (on.includes("custom_status") && !taken.includes("custom_status"))
			taken.push("custom_status");

		const missing = surfaces.filter(surface => !taken.includes(surface));

		if (dropped.length) await store.forgetSurfaces(guildId, dropped);
		if (known && missing.length && isSame(known.reading, missing))
			return { ...known, taken, reading: [...missing] };

		const now = this._dependencies.now();
		const sweep: DetectionProfileSweep = {
			guild_id: guildId,
			key_id: hasher.keyId,
			taken,
			reading: [...missing],
			cursor: "0",
			started_at: now,
			finished_at: missing.length ? null : now
		};

		if (!missing.length) {
			if (!known || dropped.length || known.reading.length || !isSame(known.taken, taken))
				await store.saveSweep(sweep);

			return null;
		}

		await store.saveSweep(sweep);

		return sweep;
	}
}

/**
 * Checks whether two lists hold the same entries.
 *
 * @param first One list.
 * @param second The other.
 * @returns Whether they do.
 */
function isSame(first: readonly string[], second: readonly string[]): boolean {
	return first.length === second.length && first.every(entry => second.includes(entry));
}
