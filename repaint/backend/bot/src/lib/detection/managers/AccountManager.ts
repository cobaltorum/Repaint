import { API } from "@discordjs/core";
import { AccountSurface, accountSignals, activeSurfaces } from "@repaint/config";
import { DetectionGapReason, DetectionSubjectType, SignalSource } from "@repaint/database";
import { Member } from "@repaint/discord-core";
import {
	AccountHasher,
	NAMED_SURFACES,
	ProfileHashes,
	ProfileSource,
	ProfileValues,
	compareProfile,
	hashProfile,
	profileValues,
	Refusal,
	ProfileStore
} from "@lib/detection/Profiles.js";
import {
	accountPictures,
	accountText,
	changedPictures,
	changedText,
	BannerFetch,
	ListedMember,
	MEMBER_PAGE,
	BannerQueue,
	ProfileSweep,
	Turns
} from "@lib/detection/AccountScans.js";
import { ACCOUNT_IMAGES_INPUT } from "@lib/detection/content/Scanner.js";
import { captureError } from "@lib/Utils.js";
import { env } from "@root/Env.js";
import { client, gatewayRedis } from "@root/Runtime.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import {
	ContentAnalysisManager,
	ProfiledMember
} from "@lib/detection/managers/ContentAnalysisManager.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";
import { PeakManager } from "@lib/detection/managers/RiskManager.js";
import { JoinProtectionManager } from "@lib/JoinProtection.js";

/**
 * The most fingerprints held in memory, so a bot handing out roles isn't a read for each member.
 */
const MAX_HELD = 50_000;

/**
 * The instance's Discord requests a second for account content.
 */
const REQUESTS_PER_SECOND = 2;

/**
 * The most members' profiles worked on at once.
 */
const MAX_RUNNING = 50;

/**
 * The most members' profiles waiting to be worked on.
 */
const MAX_WAITING = 10_000;

/**
 * How often the servers to read are listed again, in milliseconds.
 */
const LISTED_EVERY_MS = 60_000;

/**
 * How many fingerprints are deleted at a time when a server's last switch goes off.
 */
const CLEAR_BATCH = 1_000;

/**
 * What changed in a member's profile, for scanning.
 */
export interface AccountChange {
	/** The member. */
	readonly member: ProfiledMember;

	/** The surfaces that changed, or all of a joiner's. */
	readonly surfaces: readonly AccountSurface[];

	/** The profile's values. */
	readonly values: ProfileValues;
}

/**
 * Reads what a member's profile holds.
 *
 * @param member The member.
 * @returns The profile.
 */
export function profileOf(member: Member): ProfileSource {
	const { user } = member;
	const tag = user.primaryGuild;

	return {
		username: user.username,
		displayName: user.globalName,
		nickname: member.nickname,
		avatar: user.avatar,
		serverAvatar: member.avatar ?? null,
		userDecoration: user.avatarDecorationData?.asset ?? null,
		serverDecoration: member.avatarDecorationData?.asset ?? null,
		banner: user.banner,
		serverBanner: member.banner ?? null,
		tag: tag
			? {
					isShown: tag.identityEnabled,
					text: tag.tag,
					badge: tag.badge,
					guildId: tag.identityGuildId
				}
			: null
	};
}

/**
 * Notices what changes in members' profiles: a fingerprint of keyed hashes for each member, taken
 * of the whole member list when a surface is switched on, and the names they take. Nothing is
 * kept without the instance's ACCOUNT_HASH_KEY.
 */
export class AccountManager {
	/**
	 * The hasher, or null without the instance's key.
	 */
	private static readonly _hasher = AccountHasher.create(env.ACCOUNT_HASH_KEY);

	/**
	 * The fingerprints, created when first used.
	 */
	private static _profiles: ProfileStore | null = null;

	/**
	 * The banners waiting to be fetched.
	 */
	private static readonly _banners = new BannerQueue();

	/**
	 * Fingerprints held in memory, by server and member, the least lately used first.
	 */
	private static readonly _held = new Map<string, ProfileHashes>();

	/**
	 * Each member's work in turn, a bounded number at once, what waits for a member joined.
	 */
	private static readonly _turns = new Turns<() => Promise<unknown>>(
		{ running: MAX_RUNNING, waiting: MAX_WAITING },
		(waiting, newer) => async () => {
			await waiting();
			await newer();
		},
		work => work(),
		error =>
			captureError(error, "Could not take in a member's profile.", {
				component: "account_content"
			})
	);

	/**
	 * The servers whose member lists are being read, in turn.
	 */
	private static _unread: string[] = [];

	/**
	 * The servers whose fingerprints are being cleared.
	 */
	private static _cleared: string[] = [];

	/**
	 * When the servers were last listed.
	 */
	private static _listedAt = 0;

	/**
	 * Whether a tick is running.
	 */
	private static _isTicking = false;

	/**
	 * Gets the hasher.
	 *
	 * @returns The hasher, or null without the instance's key.
	 */
	public static get hasher(): AccountHasher | null {
		return AccountManager._hasher;
	}

	/**
	 * Forgets a member's fingerprint held in memory, as when it changed elsewhere.
	 *
	 * @param guildId The server.
	 * @param memberId The member.
	 */
	public static forget(guildId: string, memberId: string): void {
		AccountManager._held.delete(`${guildId}:${memberId}`);
	}

	/**
	 * Gets the fingerprints.
	 *
	 * @returns The store.
	 */
	public static get store(): ProfileStore {
		AccountManager._profiles ??= new ProfileStore(DetectionManager.dependencies);

		return AccountManager._profiles;
	}

	/**
	 * Takes in a joiner's profile.
	 *
	 * @param member The joiner.
	 */
	public static memberJoined(member: Member): void {
		AccountManager._take(member, null, true);
	}

	/**
	 * Takes in an updated member's profile.
	 *
	 * @param before The member as they were, where held.
	 * @param member The member.
	 */
	public static memberUpdated(before: Member | null, member: Member): void {
		AccountManager._take(member, before, false);
	}

	/**
	 * Forgets a member who left.
	 *
	 * @param guildId The server.
	 * @param userId The member.
	 */
	public static memberLeft(guildId: string, userId: string): void {
		if (!AccountManager._hasher) return;

		AccountManager._inTurn(`${guildId}:${userId}`, async () => {
			const config = await ConfigManager.getGuildConfig(guildId);

			AccountManager._held.delete(`${guildId}:${userId}`);

			if (activeSurfaces(config.data.detection).length)
				await AccountManager.store.remove(guildId, userId);
		});
	}

	/**
	 * Compares a member's profile with their fingerprint, keeps what's new, and says what changed.
	 * A member with no fingerprint is compared with the member as held, where the bot still has
	 * them; otherwise their fingerprint is taken and nothing counts as changed.
	 *
	 * @param config The server's configuration.
	 * @param member The member.
	 * @param before The member as they were, where held.
	 * @param isJoin Whether they just joined, which reads every surface.
	 * @returns What changed, or null.
	 */
	public static async observe(
		config: GuildConfig,
		member: Member,
		before: Member | null,
		isJoin: boolean
	): Promise<AccountChange | null> {
		const hasher = AccountManager._hasher;

		if (!hasher || member.user.bot || !AccountManager.isReading(config)) return null;

		const guildId = config.id;
		const active = activeSurfaces(config.data.detection);
		// A member's profile holds no custom status; those arrive as presences.
		const surfaces = active.filter(surface => surface !== "custom_status");
		// A joiner starts with none, so the first one they take is new.
		const startsStatus = isJoin && active.includes("custom_status");

		if (!surfaces.length && !startsStatus) return null;

		const values = profileValues(profileOf(member));
		const now = hashProfile(hasher, guildId, values, surfaces);
		const was = before
			? hashProfile(hasher, guildId, profileValues(profileOf(before)), surfaces)
			: null;

		// A banner Discord didn't send is only worth fetching when something of theirs changed.
		const isTouched =
			before !== null &&
			JSON.stringify(profileValues(profileOf(before))) !== JSON.stringify(values);
		const wantsBanner =
			surfaces.includes("banner") &&
			values.banner === undefined &&
			AccountManager._readsPictures(config);

		// Most updates are of roles and the like, and need nothing read.
		if (!isJoin && was && !compareProfile(was, now).isNew && !(wantsBanner && isTouched))
			return null;

		const changed = await AccountManager._keep(config, hasher, member.id, {
			now,
			was,
			isJoin,
			surfaces,
			startsStatus
		});
		const isLeftOut = AccountManager._isLeftOut(config, member);

		if (wantsBanner && (isJoin || isTouched || changed.length > 0) && !isLeftOut)
			AccountManager._awaitBanner(config, member, isJoin);

		if (!changed.length || isLeftOut) return null;

		await AccountManager._keepNames(config, hasher, member.id, changed, values);

		return { member, surfaces: changed, values };
	}

	/**
	 * Reads a page of a server's member list for fingerprints, and clears a server whose last
	 * switch went off. Called every second.
	 *
	 * @returns A promise that resolves once the step is done.
	 */
	public static async tick(): Promise<void> {
		const hasher = AccountManager._hasher;

		if (!hasher || AccountManager._isTicking) return;

		AccountManager._isTicking = true;

		try {
			if (Date.now() - AccountManager._listedAt >= LISTED_EVERY_MS)
				await AccountManager._list();

			const cleared = AccountManager._cleared.shift();

			if (cleared && (await AccountManager.store.clear(cleared, CLEAR_BATCH)))
				AccountManager._cleared.push(cleared);

			await AccountManager._sweepNext(hasher);
			await AccountManager._fetchBanner(hasher);
		} finally {
			AccountManager._isTicking = false;
		}
	}

	/**
	 * Checks whether a server reads profiles.
	 *
	 * @param config The server's configuration.
	 * @returns Whether it does.
	 */
	public static isReading(config: GuildConfig): boolean {
		const { detection } = config.data;

		return (
			detection.enabled &&
			detection.content_analysis.enabled &&
			activeSurfaces(detection).length > 0
		);
	}

	/**
	 * Compares a member's hashes with what's kept, and keeps what's new.
	 *
	 * @param config The server's configuration.
	 * @param hasher The hasher.
	 * @param memberId The member.
	 * @param profile The hashes now, as they were where held, whether they joined, and the
	 * surfaces on.
	 * @returns The surfaces that changed.
	 */
	private static async _keep(
		config: GuildConfig,
		hasher: AccountHasher,
		memberId: string,
		profile: {
			readonly now: ProfileHashes;
			readonly was: ProfileHashes | null;
			readonly isJoin: boolean;
			readonly surfaces: readonly AccountSurface[];
			readonly startsStatus?: boolean;
		}
	): Promise<AccountSurface[]> {
		const { now, was, isJoin, surfaces } = profile;
		const key = `${config.id}:${memberId}`;
		const kept = isJoin
			? null
			: (AccountManager._held.get(key) ??
				(await AccountManager.store.read(config.id, memberId, hasher.keyId)));
		const baseline = kept || was ? { ...was, ...kept } : null;
		const compared = baseline ? compareProfile(baseline, now) : null;
		const next: ProfileHashes = {
			...(compared?.next ?? now),
			...(isJoin && profile.startsStatus ? { custom_status: "" } : {})
		};

		if (!kept || compared?.isNew) {
			// An update carries no status, so the one kept stays; a joiner starts afresh.
			const refusal = await AccountManager.store.write(
				DetectionManager.context(config),
				hasher.keyId,
				[{ memberId, hashes: next }],
				(held, given) =>
					isJoin || held.custom_status === undefined
						? given
						: { ...given, custom_status: held.custom_status }
			);

			if (refusal) AccountManager.refused(config, refusal);
			else AccountManager._hold(key, next);
		} else AccountManager._hold(key, kept);

		return isJoin ? surfaces.filter(surface => now[surface]) : (compared?.changed ?? []);
	}

	/**
	 * Keeps the new names a member took.
	 *
	 * @param config The server's configuration.
	 * @param hasher The hasher.
	 * @param memberId The member.
	 * @param changed The surfaces that changed.
	 * @param values The profile's values.
	 * @returns A promise that resolves once they're kept.
	 */
	private static async _keepNames(
		config: GuildConfig,
		hasher: AccountHasher,
		memberId: string,
		changed: readonly AccountSurface[],
		values: ProfileValues
	): Promise<void> {
		for (const surface of changed) {
			const value = values[surface];

			if (!value || !NAMED_SURFACES.has(surface)) continue;

			const hasRoom = await AccountManager.store.addName(
				DetectionManager.context(config),
				{
					memberId,
					surface,
					value,
					valueHash: hasher.hash(config.id, value)
				}
			);

			if (!hasRoom) AccountManager.refused(config, "storage");
		}
	}

	/**
	 * Reads the next page of the next server's member list.
	 *
	 * @param hasher The hasher.
	 * @returns A promise that resolves once it's read.
	 */
	private static async _sweepNext(hasher: AccountHasher): Promise<void> {
		const guildId = AccountManager._unread.shift();

		if (!guildId) return;

		const config = await ConfigManager.getGuildConfig(guildId);

		if (!AccountManager.isReading(config)) return;

		const step = await AccountManager._sweeper(hasher).step(
			DetectionManager.context(config),
			activeSurfaces(config.data.detection)
		);

		if (step.refusal) AccountManager.refused(config, step.refusal);
		// To the back of the line, so one large server doesn't hold the rest up.
		if (step.state !== "done") AccountManager._unread.push(guildId);
	}

	/**
	 * Makes what reads member lists.
	 *
	 * @param hasher The hasher.
	 * @returns The sweep.
	 */
	private static _sweeper(hasher: AccountHasher): ProfileSweep {
		return new ProfileSweep({
			store: AccountManager.store,
			hasher,
			listMembers,
			takeRequest: () => AccountManager.takeRequest(),
			isBusy: guildId => AccountManager.isBusy(guildId),
			now: () => new Date()
		});
	}

	/**
	 * Checks whether a server's account work should wait, while a join wave peaks or join
	 * protection is in raid mode.
	 *
	 * @param guildId The server.
	 * @returns Whether it should.
	 */
	public static isBusy(guildId: string): boolean {
		return (
			JoinProtectionManager.isRaiding(guildId) ||
			PeakManager.active(guildId).some(peak => peak.kind === "join_wave")
		);
	}

	/**
	 * Takes one of the instance's Discord requests for account content, shared through Redis.
	 *
	 * @returns Whether one was free this second.
	 */
	public static async takeRequest(): Promise<boolean> {
		const key = `repaint:detection:account:requests:${Math.floor(Date.now() / 1_000)}`;

		try {
			const used = await gatewayRedis.incr(key);

			if (used === 1) await gatewayRedis.pexpire(key, 5_000);

			return used <= REQUESTS_PER_SECOND;
		} catch (error) {
			captureError(error, "Could not count a request for account content.", {
				component: "account_content"
			});

			return false;
		}
	}

	/**
	 * Lists the servers whose member lists need reading, and those to clear.
	 *
	 * @returns A promise that resolves once they're listed.
	 */
	private static async _list(): Promise<void> {
		AccountManager._listedAt = Date.now();

		const guildIds = [...client.state.guilds.keys()];
		const sweeps = await AccountManager.store.sweeps(guildIds);
		const started = new Set(sweeps.map(sweep => sweep.guild_id));
		const unread: string[] = [];
		const cleared: string[] = [];

		for (const guildId of guildIds) {
			const config = await ConfigManager.getGuildConfig(guildId);

			// Scanning switched off for a while keeps what was taken; no surface keeps nothing.
			if (AccountManager.isReading(config)) unread.push(guildId);
			else if (started.has(guildId) && !activeSurfaces(config.data.detection).length)
				cleared.push(guildId);
		}

		AccountManager._unread = unread;
		AccountManager._cleared = cleared;
	}

	/**
	 * Checks whether a server's pictures would be asked anything: only custom signals read them.
	 *
	 * @param config The server's configuration.
	 * @returns Whether they would.
	 */
	private static _readsPictures(config: GuildConfig): boolean {
		return accountSignals(config.data.detection, config.limit("custom_signals")).length > 0;
	}

	/**
	 * Checks whether a member has a role scanning leaves out.
	 *
	 * @param config The server's configuration.
	 * @param member The member.
	 * @returns Whether they do.
	 */
	private static _isLeftOut(config: GuildConfig, member: Member): boolean {
		const immune = config.data.detection.content_analysis.immune_roles;

		return immune.some(role => member.roles.includes(role));
	}

	/**
	 * Takes in a member's profile, in turn with their other changes.
	 *
	 * @param member The member.
	 * @param before The member as they were, where held.
	 * @param isJoin Whether they just joined.
	 */
	private static _take(member: Member, before: Member | null, isJoin: boolean): void {
		if (!AccountManager._hasher) return;

		AccountManager._inTurn(`${member.guildId}:${member.id}`, async () => {
			const config = await ConfigManager.getGuildConfig(member.guildId);

			const change = await AccountManager.observe(config, member, before, isJoin);

			if (change) await AccountManager.scan(config, change);
		});
	}

	/**
	 * Sends what changed in a member's names and tag to be scanned, leaving out values withheld
	 * before.
	 *
	 * @param config The server's configuration.
	 * @param change What changed.
	 * @returns A promise that resolves once it's queued or passed over.
	 */
	public static async scan(config: GuildConfig, change: AccountChange): Promise<void> {
		const hasher = AccountManager._hasher;

		if (!hasher) return;

		const changed = changedText({
			guildId: config.id,
			surfaces: change.surfaces,
			values: change.values,
			hasher
		});
		const withheld = await AccountManager.store.withheld(
			config.id,
			changed.map(entry => entry.hash)
		);
		const text = accountText(
			config.id,
			hasher,
			changed.filter(entry => !withheld.has(entry.hash))
		);

		if (text) await ContentAnalysisManager.scanAccount(config, change.member, text);

		await AccountManager._scanPictures(config, change.member, change.surfaces, change.values);
	}

	/**
	 * Sends a member's changed pictures to be scanned, leaving out pictures withheld before.
	 *
	 * @param config The server's configuration.
	 * @param member The member.
	 * @param surfaces The surfaces that changed.
	 * @param values The profile's values.
	 * @returns A promise that resolves once they're queued or passed over.
	 */
	private static async _scanPictures(
		config: GuildConfig,
		member: ProfiledMember,
		surfaces: readonly AccountSurface[],
		values: ProfileValues
	): Promise<void> {
		const hasher = AccountManager._hasher;

		if (!hasher) return;

		const changed = changedPictures({
			guildId: config.id,
			memberId: member.id,
			surfaces,
			values,
			hasher
		});
		const withheld = await AccountManager.store.withheld(
			config.id,
			changed.map(entry => entry.hash)
		);
		const pictures = accountPictures(
			config.id,
			hasher,
			changed.filter(entry => !withheld.has(entry.hash)),
			ConfigManager.global.detection.media.max_items
		);

		if (pictures) await ContentAnalysisManager.scanAccountPictures(config, member, pictures);
	}

	/**
	 * Waits a member's banner to be fetched, since Discord didn't send it. Past the most waiting,
	 * their pictures are recorded as unread.
	 *
	 * @param config The server's configuration.
	 * @param member The member.
	 * @param isJoin Whether they just joined.
	 */
	private static _awaitBanner(config: GuildConfig, member: Member, isJoin: boolean): void {
		const isQueued = AccountManager._banners.add({
			guildId: config.id,
			memberId: member.id,
			isJoin,
			roles: [...member.roles]
		});

		if (!isQueued) missedPictures(config.id, member.id, DetectionGapReason.OverBudget);
	}

	/**
	 * Fetches the next waiting banner, within the instance's requests, and scans it where it
	 * changed or the member just joined.
	 *
	 * @param hasher The hasher.
	 * @returns A promise that resolves once it's fetched or passed over.
	 */
	private static async _fetchBanner(hasher: AccountHasher): Promise<void> {
		if (AccountManager._banners.isEmpty || !(await AccountManager.takeRequest())) return;

		const fetch = AccountManager._banners.next(guildId => AccountManager.isBusy(guildId));

		if (!fetch) return;

		AccountManager._inTurn(`${fetch.guildId}:${fetch.memberId}`, () =>
			AccountManager._readBanner(hasher, fetch)
		);
	}

	/**
	 * Reads a member's banner, keeps its hash, and scans it where it changed or they just joined.
	 *
	 * @param hasher The hasher.
	 * @param fetch The member.
	 * @returns A promise that resolves once it's read.
	 */
	private static async _readBanner(hasher: AccountHasher, fetch: BannerFetch): Promise<void> {
		const { guildId, memberId } = fetch;
		const config = await ConfigManager.getGuildConfig(guildId);

		if (
			!AccountManager.isReading(config) ||
			!config.data.detection.account_content.surfaces.banner ||
			!AccountManager._readsPictures(config)
		)
			return;

		const banner = await new API(client.rest).users
			.get(memberId)
			.then(user => user.banner ?? "")
			.catch((error: unknown) => {
				captureError(error, "Could not fetch a member's banner.", {
					guild_id: guildId
				});
				missedPictures(guildId, memberId, DetectionGapReason.Unavailable);

				return null;
			});

		if (banner === null) return;

		const values: ProfileValues = { banner };
		const now = hashProfile(hasher, guildId, values, ["banner"]);
		const kept = await AccountManager.store.read(guildId, memberId, hasher.keyId);
		const compared = compareProfile(kept ?? {}, now);
		const isNew = fetch.isJoin ? Boolean(banner) : compared.changed.includes("banner");

		if (compared.isNew) {
			const refusal = await AccountManager.store.write(
				DetectionManager.context(config),
				hasher.keyId,
				[{ memberId, hashes: compared.next }]
			);

			if (refusal) AccountManager.refused(config, refusal);
			else AccountManager._hold(`${guildId}:${memberId}`, compared.next);
		}

		if (isNew)
			await AccountManager._scanPictures(
				config,
				{ id: memberId, roles: fetch.roles },
				["banner"],
				values
			);
	}

	/**
	 * Runs a member's work after what's already running for them.
	 *
	 * @param key The server and member.
	 * @param work The work.
	 */
	private static _inTurn(key: string, work: () => Promise<unknown>): void {
		// Past the most waiting, a member's change is left for their next one.
		AccountManager._turns.add(key, work);
	}

	/**
	 * Holds a member's fingerprint in memory.
	 *
	 * @param key The server and member.
	 * @param hashes The fingerprint.
	 */
	private static _hold(key: string, hashes: ProfileHashes): void {
		AccountManager._held.delete(key);
		AccountManager._held.set(key, hashes);

		const oldest = AccountManager._held.keys().next();

		if (AccountManager._held.size > MAX_HELD && !oldest.done)
			AccountManager._held.delete(oldest.value);
	}

	/**
	 * Tells the Error Log why a profile wasn't kept.
	 *
	 * @param config The server's configuration.
	 * @param refusal Why.
	 */
	public static refused(config: GuildConfig, refusal: Refusal): void {
		BotErrorManager.record({
			code:
				refusal === "limit"
					? "detection_account_fingerprints"
					: "detection_storage_low",
			guildId: config.id,
			operation: "Keep what a member's profile holds."
		});
	}
}

/**
 * Reads a page of a server's members from Discord, past the cache, which a whole member list
 * would fill.
 *
 * @param guildId The server.
 * @param after The last member read.
 * @returns The members.
 */
async function listMembers(guildId: string, after: string): Promise<ListedMember[]> {
	const members = await new API(client.rest).guilds.getMembers(guildId, {
		limit: MEMBER_PAGE,
		after
	});

	return members.map(member => {
		const tag = member.user.primary_guild;

		return {
			id: member.user.id,
			isBot: member.user.bot === true,
			values: profileValues({
				username: member.user.username,
				displayName: member.user.global_name,
				nickname: member.nick ?? null,
				avatar: member.user.avatar,
				serverAvatar: member.avatar ?? null,
				userDecoration: member.user.avatar_decoration_data?.asset ?? null,
				serverDecoration: member.avatar_decoration_data?.asset ?? null,
				banner: member.user.banner ?? null,
				serverBanner: member.banner ?? null,
				tag: tag
					? {
							isShown: tag.identity_enabled === true,
							text: tag.tag ?? null,
							badge: tag.badge ?? null,
							guildId: tag.identity_guild_id ?? null
						}
					: null
			})
		};
	});
}

/**
 * Records that a member's pictures couldn't be read.
 *
 * @param guildId The server.
 * @param memberId The member.
 * @param reason Why.
 */
function missedPictures(guildId: string, memberId: string, reason: DetectionGapReason): void {
	void DetectionManager.submit(
		guildId,
		{ source: SignalSource.Content },
		{
			gaps: [
				{
					subject: { type: DetectionSubjectType.Member, id: memberId },
					memberId,
					input: ACCOUNT_IMAGES_INPUT,
					reason
				}
			]
		}
	).catch((error: unknown) => {
		captureError(error, "Could not record unread profile pictures.", { guild_id: guildId });
	});
}
