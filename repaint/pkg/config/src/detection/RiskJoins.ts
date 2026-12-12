import { DetectionSubjectType } from "@repaint/database";

import { riskKey, riskKind } from "./RiskKinds.js";
import { nameLikeness, prepareName, type PreparedName } from "./RiskNames.js";
import type { RiskSettings } from "./RiskSettings.js";
import type { SignalInput } from "./Signals.js";

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * The most joins remembered for one server.
 */
const MAX_JOINS = 1_000;

/**
 * The most servers whose joins are remembered.
 */
const MAX_SERVERS = 10_000;

/**
 * A member as Risk Analysis reads them as they join or rename.
 */
export interface RiskMember {
	/** Their ID. */
	readonly id: string;

	/** When their account was made, in milliseconds since 1970. */
	readonly createdAt: number;

	/** Their username, display name, and nickname. */
	readonly names: readonly (string | null | undefined)[];

	/** Their avatar's hash. */
	readonly avatar: string | null;
}

/**
 * A banned account's names, ready to compare.
 */
export interface BannedName {
	/** The banned account. */
	readonly userId: string;

	/** Its names. */
	readonly names: readonly PreparedName[];

	/** Its avatar's hash. */
	readonly avatar: string | null;

	/** Their avatar's fingerprint, where avatars are compared. */
	readonly print?: string | null;
}

/**
 * How someone last left: kicked, or let back after a ban.
 */
export interface RecentExit {
	/** Which. */
	readonly kind: "kick" | "unban";

	/** When, in milliseconds since 1970. */
	readonly at: number;
}

/**
 * Checks a member's names against banned members'. The signal names the banned account it's
 * like, so its case can say who, to those who may see the server's bans.
 *
 * @param member The member.
 * @param banned The banned members' names.
 * @param settings The server's checks.
 * @param now The time.
 * @returns The signal, or null when no name is alike enough.
 */
export function bannedNameSignal(
	member: RiskMember,
	banned: readonly BannedName[],
	settings: RiskSettings,
	now: Date
): SignalInput | null {
	if (!settings.banned_name.enabled || !banned.length) return null;

	const names = member.names.flatMap(name => (name ? [prepareName(name)] : []));
	let best: { entry: BannedName; likeness: number } | null = null;

	for (const entry of banned) {
		if (entry.userId === member.id) continue;

		for (const name of names)
			for (const other of entry.names) {
				const likeness = nameLikeness(name, other);

				if (!best || likeness > best.likeness) best = { entry, likeness };
			}
	}

	if (!best || best.likeness * 100 < settings.banned_name.alike_percent) return null;

	return {
		...memberSignal("banned_name", member, settings, now, {
			alike_percent: Math.round(best.likeness * 100),
			...(member.avatar && best.entry.avatar === member.avatar
				? { same_avatar: true }
				: {})
		}),
		confidence: best.likeness,
		related: [{ type: DetectionSubjectType.Member, id: best.entry.userId }]
	};
}

/**
 * Checks a member who joined: a young account, a name like a banned member's, and a quick return.
 *
 * @param data The member, the server's checks, the banned members' names, how the member last
 * left, and the time.
 * @returns The signals.
 */
export function joinSignals(data: {
	readonly member: RiskMember;
	readonly settings: RiskSettings;
	readonly banned: readonly BannedName[];
	readonly exit: RecentExit | null;
	readonly now: Date;
}): SignalInput[] {
	const { member, settings, exit, now } = data;
	const signals: SignalInput[] = [];
	const age = now.getTime() - member.createdAt;

	if (settings.young_account.enabled && age < settings.young_account.younger_than_days * DAY_MS)
		signals.push(
			memberSignal("young_account", member, settings, now, {
				age_days: Math.max(0, Math.floor(age / DAY_MS))
			})
		);

	const alike = bannedNameSignal(member, data.banned, settings, now);

	if (alike) signals.push(alike);

	if (
		settings.quick_return.enabled &&
		exit &&
		now.getTime() - exit.at <= settings.quick_return.within_days * DAY_MS
	)
		signals.push(
			memberSignal("quick_return", member, settings, now, {
				after: exit.kind,
				days: Math.max(0, Math.floor((now.getTime() - exit.at) / DAY_MS))
			})
		);

	return signals;
}

/**
 * Counts each server's recent joins, in memory, to notice a wave.
 */
export class JoinWaves {
	/**
	 * Each server's recent joins, the server least lately joined first.
	 */
	private readonly _joins = new Map<string, number[]>();

	/**
	 * Counts a join.
	 *
	 * @param guildId The server.
	 * @param settings Its checks.
	 * @param now The time.
	 * @returns A join wave's signal, or null.
	 */
	public join(guildId: string, settings: RiskSettings, now: Date): SignalInput | null {
		const { enabled, joins, within_seconds: withinSeconds } = settings.join_wave;

		if (!enabled) {
			this._joins.delete(guildId);
			return null;
		}

		const since = now.getTime() - withinSeconds * 1_000;
		const recent = (this._joins.get(guildId) ?? []).filter(at => at > since);

		recent.push(now.getTime());

		if (recent.length > MAX_JOINS) recent.shift();

		this._joins.delete(guildId);
		this._joins.set(guildId, recent);

		const oldest = this._joins.keys().next();

		if (this._joins.size > MAX_SERVERS && !oldest.done) this._joins.delete(oldest.value);

		if (recent.length < joins) return null;

		return {
			kind: riskKind("join_wave"),
			subject: { type: DetectionSubjectType.Server, id: guildId },
			confidence: 1,
			evidence: { joins: recent.length, seconds: withinSeconds },
			idempotencyKey: riskKey("join_wave", guildId, now, settings.cooldown_minutes)
		};
	}
}

/**
 * Tells how alike two avatar fingerprints are: the share of their 64 bits that agree.
 *
 * @param first One fingerprint, as hex.
 * @param second The other.
 * @returns The likeness, from 0 to 1.
 */
export function printLikeness(first: string, second: string): number {
	let differs = BigInt(`0x${first}`) ^ BigInt(`0x${second}`);
	let bits = 0;

	for (; differs; differs &= differs - 1n) bits += 1;

	return 1 - bits / 64;
}

/**
 * Checks a joiner's avatar against banned members': Discord's very same picture, or a fingerprint
 * alike enough.
 *
 * @param member The joiner.
 * @param banned The banned members.
 * @param settings The server's checks.
 * @param now The time.
 * @param print The joiner's avatar's fingerprint, where it was read.
 * @returns The signal, or null.
 */
export function bannedAvatarSignal(
	member: RiskMember,
	banned: readonly BannedName[],
	settings: RiskSettings,
	now: Date,
	print: string | null = null
): SignalInput | null {
	const check = settings.banned_name;

	if (!check.enabled || !check.compare_avatars || !member.avatar) return null;

	let best: { entry: BannedName; likeness: number; isSame: boolean } | null = null;

	for (const entry of banned) {
		if (entry.userId === member.id) continue;

		const isSame = entry.avatar === member.avatar;
		const likeness = isSame
			? 1
			: print && entry.print
				? printLikeness(print, entry.print)
				: 0;

		if (!best || likeness > best.likeness) best = { entry, likeness, isSame };
	}

	if (!best || best.likeness * 100 < check.avatar_alike_percent) return null;

	const signal = memberSignal("banned_name", member, settings, now, {
		avatar_alike_percent: Math.round(best.likeness * 100),
		...(best.isSame && { same_avatar: true })
	});

	return {
		...signal,
		// Its own key, so names found alike later are still told of.
		idempotencyKey: `${signal.idempotencyKey}:avatar`,
		confidence: check.avatar_alone_percent / 100,
		related: [{ type: DetectionSubjectType.Member, id: best.entry.userId }]
	};
}

/**
 * Makes a signal about a member.
 *
 * @param check The check.
 * @param member The member.
 * @param settings The server's checks.
 * @param now The time.
 * @param evidence What the check found.
 * @returns The signal.
 */
function memberSignal(
	check: "young_account" | "banned_name" | "quick_return",
	member: RiskMember,
	settings: RiskSettings,
	now: Date,
	evidence: Record<string, unknown>
): SignalInput {
	return {
		kind: riskKind(check),
		subject: { type: DetectionSubjectType.Member, id: member.id },
		confidence: 1,
		evidence,
		idempotencyKey: riskKey(check, member.id, now, settings.cooldown_minutes)
	};
}
