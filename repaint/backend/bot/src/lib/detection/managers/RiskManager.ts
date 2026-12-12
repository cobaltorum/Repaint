import {
	Peak,
	PeakBoard,
	PeakSighting,
	SignalInput,
	riskCheckOf,
	BannedName,
	ChannelMood,
	ChannelTraffic,
	CopiedMessages,
	FlagSurges,
	JoinWaves,
	RiskCheck,
	RiskMember,
	bannedAvatarSignal,
	bannedNameSignal,
	hearsRiskCheck,
	joinSignals,
	mentionSignal,
	riskKey,
	riskKind
} from "@repaint/config";
import { Snowflake } from "@discordjs/core";
import { DetectionSubjectType, SignalSource } from "@repaint/database";
import { GuildMessage, Member, User } from "@repaint/discord-core";
import { client } from "@root/Runtime.js";
import { explainBotError, BotErrorManager } from "@lib/BotErrors.js";
import { captureError } from "@lib/Utils.js";
import { DETECTION_ALERT_WEBHOOKS, AlertChannelManager } from "@lib/detection/managers/Discord.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { PeakPosts } from "@lib/detection/PeakPosts.js";
import {
	ContentAnalysisManager,
	messageScope
} from "@lib/detection/managers/ContentAnalysisManager.js";
import { scopeVerdict } from "@lib/detection/content/Filters.js";
import { DetectionGuildContext } from "@lib/detection/Types.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";
import { Turns } from "@lib/detection/AccountScans.js";
import { AvatarPrints } from "@lib/detection/Risk.js";
import { mediaService } from "@lib/detection/content/Media.js";

/**
 * Each server's active peaks: a channel far busier than usual or drawing many flags, a wave of
 * joins, scanning falling behind, and messages going unchecked. They're posted where a server
 * asks, and shown on the Live page.
 */
export class PeakManager {
	/**
	 * Every server's active peaks.
	 */
	private static readonly _board = new PeakBoard();

	/**
	 * Posts peaks, created when first used.
	 */
	private static _posts: PeakPosts | null = null;

	/**
	 * Notes a sighting, and posts the peak when it starts one.
	 *
	 * @param guildId The server.
	 * @param sighting What was seen.
	 */
	public static sight(guildId: string, sighting: PeakSighting): void {
		const started = PeakManager._board.sight(guildId, sighting, Date.now());

		if (started) PeakManager._tell(guildId, PeakManager._poster.started(guildId, started));
	}

	/**
	 * Notes the peaks risk signals show: channel spikes, flag surges, and join waves.
	 *
	 * @param guildId The server.
	 * @param signals The signals Risk Analysis found.
	 */
	public static sightSignals(guildId: string, signals: readonly SignalInput[]): void {
		for (const signal of signals) {
			const check = riskCheckOf(signal.kind);
			const evidence: unknown = signal.evidence;
			const read = (key: string): number => {
				const value =
					typeof evidence === "object" && evidence !== null
						? Reflect.get(evidence, key)
						: undefined;

				return typeof value === "number" ? value : 0;
			};

			if (check === "channel_spike")
				PeakManager.sight(guildId, {
					kind: check,
					channelId: signal.channelId,
					value: read("messages")
				});
			else if (check === "flag_surge")
				PeakManager.sight(guildId, {
					kind: check,
					channelId: signal.channelId,
					value: read("signals")
				});
			else if (check === "join_wave")
				PeakManager.sight(guildId, { kind: check, value: read("joins") });
		}
	}

	/**
	 * Notes servers whose scanning is behind, and ends the peaks that calmed down. Called every few
	 * seconds.
	 */
	public static tick(): void {
		for (const guildId of ContentAnalysisManager.gated())
			PeakManager.sight(guildId, { kind: "gate", value: 1 });

		for (const { guildId, peak } of PeakManager._board.settle(Date.now()))
			PeakManager._tell(guildId, PeakManager._poster.ended(guildId, peak));
	}

	/**
	 * Lists a server's active peaks.
	 *
	 * @param guildId The server.
	 * @returns The peaks, the oldest first.
	 */
	public static active(guildId: string): Peak[] {
		return PeakManager._board.active(guildId, Date.now());
	}

	/**
	 * Gets what posts peaks.
	 *
	 * @returns The poster.
	 */
	private static get _poster(): PeakPosts {
		PeakManager._posts ??= new PeakPosts({
			settings: async guildId => {
				const { detection } = (await ConfigManager.getGuildConfig(guildId)).data;
				const { peaks } = detection.risk_analysis;

				return {
					isEnabled: detection.enabled,
					webhook: peaks.webhook,
					mentionRoles: peaks.mention_roles,
					repeatAfterMs: peaks.repeat_after_minutes * 60_000
				};
			},
			render: async (guildId, key, variables) => {
				const config = await ConfigManager.getGuildConfig(guildId);

				return key === "detection.peak_started"
					? config.render("detection.peak_started", variables)
					: config.render("detection.peak_ended", variables);
			},
			webhooks: DETECTION_ALERT_WEBHOOKS,
			onError: (error, guildId) => void PeakManager._report(error, guildId)
		});

		return PeakManager._posts;
	}

	/**
	 * Reports a failed post: one an admin can fix goes in the Error Log.
	 *
	 * @param error What went wrong.
	 * @param guildId The server.
	 * @returns A promise that resolves once it's reported.
	 */
	private static async _report(error: unknown, guildId: string): Promise<void> {
		const known = explainBotError(error);

		if (!known) {
			captureError(error, "Could not post an active peak.", { guildId });
			return;
		}

		const { detection } = (await ConfigManager.getGuildConfig(guildId)).data;

		BotErrorManager.record({
			code: known.code,
			guildId,
			operation: "Post an active peak.",
			channelId: detection.risk_analysis.peaks.webhook?.channel_id
		});
	}

	/**
	 * Runs a post or an edit in the background.
	 *
	 * @param guildId The server.
	 * @param work The post or edit.
	 */
	private static _tell(guildId: string, work: Promise<void>): void {
		void work.catch((error: unknown) => {
			captureError(error, "Could not post an active peak.", { guildId });
		});
	}
}

/**
 * How long reading an avatar's fingerprint may take, in milliseconds.
 */
const PRINT_TIMEOUT_MS = 5_000;

/**
 * How many joiners' avatars are compared at once, and wait.
 */
const JOIN_PRINTS = { running: 4, waiting: 200 };

/**
 * How many banned accounts' avatars are fingerprinted at once, and wait.
 */
const BAN_PRINTS = { running: 2, waiting: 1_000 };

/**
 * The checks of messages as they arrive.
 */
const MESSAGE_CHECKS = ["mass_mention", "channel_spike", "copy_paste"] as const;

/**
 * How long a server's banned names are held in memory, in milliseconds.
 */
const HELD_MS = 5 * 60_000;

/**
 * The most servers whose banned names are held.
 */
const MAX_HELD = 1_000;

/**
 * Risk Analysis's checks of joins, renames, bans, kicks, and moderation catches. Each sends
 * signals only where the server turned its check on and a running flow listens for them, and none
 * of what it keeps holds anything a member wrote.
 */
export class RiskManager {
	/**
	 * Each server's recent joins.
	 */
	private static readonly _waves = new JoinWaves();

	/**
	 * Each channel's message rate.
	 */
	private static readonly _traffic = new ChannelTraffic();

	/**
	 * Each channel's recently sampled hostility.
	 */
	private static readonly _moods = new ChannelMood();

	/**
	 * Each channel's recent content signals.
	 */
	private static readonly _surges = new FlagSurges();

	/**
	 * Each channel's recent joiners' messages.
	 */
	private static readonly _copies = new CopiedMessages();

	/**
	 * Each server's banned names, as last read.
	 */
	private static readonly _banned = new Map<
		string,
		{ readonly names: Promise<BannedName[]>; readonly until: number }
	>();

	/**
	 * Fingerprints of avatars, read by the media service.
	 */
	private static readonly _avatars = new AvatarPrints(async url =>
		(await mediaService()).print(
			url,
			ConfigManager.global.detection.media.max_bytes,
			PRINT_TIMEOUT_MS
		)
	);

	/**
	 * Joiners' avatars waiting to be compared.
	 */
	private static readonly _joinPrints = new Turns<{ guildId: string; member: RiskMember }>(
		JOIN_PRINTS,
		(_, newer) => newer,
		({ guildId, member }) => RiskManager._compareAvatar(guildId, member),
		(error, { guildId }) => captureError(error, "Compare a joiner's avatar.", { guildId })
	);

	/**
	 * Banned accounts' avatars waiting to be fingerprinted.
	 */
	private static readonly _banPrints = new Turns<{
		guildId: string;
		userId: string;
		avatar: string;
	}>(
		BAN_PRINTS,
		(_, newer) => newer,
		ban => RiskManager._printBan(ban),
		(error, { guildId }) =>
			captureError(error, "Fingerprint a banned account's avatar.", { guildId })
	);

	/**
	 * Checks a member who joined.
	 *
	 * @param member The member.
	 */
	public static memberJoined(member: Member): void {
		RiskManager._run(member.guildId, "Check a member who joined for risk.", async config => {
			if (member.user.bot) return [];

			const settings = config.data.detection.risk_analysis;
			const now = new Date();
			const wave = RiskManager._waves.join(config.id, settings, now);
			const [banned, exit] = await Promise.all([
				RiskManager._hears(config, "banned_name")
					? RiskManager._bannedNames(config.id)
					: [],
				RiskManager._hears(config, "quick_return")
					? DetectionManager.departures.lastExit(config.id, member.id)
					: null
			]);

			const found = joinSignals({
				member: riskMember(member),
				settings,
				banned,
				exit,
				now
			});

			RiskManager._awaitAvatar(config, member, banned, found);

			return [...found, ...(wave ? [wave] : [])];
		});
	}

	/**
	 * Checks a message as it arrives: a mass mention, a channel spike, and copied messages from new
	 * members. A message the server leaves out of scanning isn't read.
	 *
	 * @param message The message.
	 */
	public static messageSent(message: GuildMessage): void {
		if (message.author.bot || message.webhookId) return;

		RiskManager._run(message.guildId, "Check a message for risk.", async config => {
			const { detection } = config.data;
			// Counted while a check is on: a channel spike is a peak whether or not a flow listens.
			const heard = MESSAGE_CHECKS.filter(check => detection.risk_analysis[check].enabled);

			if (
				!heard.length ||
				scopeVerdict(detection.content_analysis, messageScope(message)) !== "scanned"
			)
				return [];

			const settings = detection.risk_analysis;
			const now = new Date();
			const seen = {
				id: message.id,
				guildId: message.guildId,
				channelId: message.channelId,
				authorId: message.author.id,
				text: message.content,
				mentions:
					new Set(message.mentions.map(user => user.id)).size +
					new Set(message.mentionRoleIds).size,
				mentionsEveryone: message.mentionEveryone,
				authorJoinedAt: message.member?.joinedAt?.getTime() ?? null
			};
			const mention = heard.includes("mass_mention")
				? mentionSignal(seen, settings, now)
				: null;
			const spike = heard.includes("channel_spike")
				? RiskManager._traffic.message(
						message.guildId,
						message.channelId,
						settings,
						now
					)
				: null;

			return [
				...(mention ? [mention] : []),
				...(spike ? [spike] : []),
				...(heard.includes("copy_paste")
					? RiskManager._copies.message(seen, settings, now)
					: [])
			];
		});
	}

	/**
	 * Counts a sampled message's hostility toward its channel's mood.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param score The message's hostility, from 0 to 1.
	 */
	public static moodSampled(guildId: string, channelId: string, score: number): void {
		RiskManager._run(guildId, "Judge a channel's mood.", async config => {
			const signal = RiskManager._moods.sample(
				guildId,
				channelId,
				score,
				config.data.detection.risk_analysis,
				new Date()
			);

			return signal ? [signal] : [];
		});
	}

	/**
	 * Drops message texts too old to be compared, in channels gone quiet.
	 *
	 * @param now The time, in milliseconds.
	 */
	public static sweep(now: number): void {
		RiskManager._copies.sweep(now);
	}

	/**
	 * Counts content signals stored about channels, to notice a surge.
	 *
	 * @param guildId The server.
	 * @param channelIds Each new signal's channel.
	 */
	public static contentFlagged(guildId: string, channelIds: readonly string[]): void {
		if (!channelIds.length) return;

		RiskManager._run(guildId, "Count flags in a channel.", async config => {
			if (!config.data.detection.risk_analysis.flag_surge.enabled) return [];

			const now = new Date();

			return channelIds.flatMap(
				channelId =>
					RiskManager._surges.flag(
						guildId,
						channelId,
						config.data.detection.risk_analysis,
						now
					) ?? []
			);
		});
	}

	/**
	 * Checks a member whose names changed.
	 *
	 * @param before The member before, if the bot held them.
	 * @param member The member now.
	 */
	public static memberRenamed(before: Member | null, member: Member): void {
		const isUnchanged =
			before !== null &&
			before.nickname === member.nickname &&
			before.user.username === member.user.username &&
			before.user.globalName === member.user.globalName;

		if (isUnchanged || member.user.bot) return;

		RiskManager._run(member.guildId, "Check a renamed member for risk.", async config => {
			if (!RiskManager._hears(config, "banned_name")) return [];

			const signal = bannedNameSignal(
				riskMember(member),
				await RiskManager._bannedNames(config.id),
				config.data.detection.risk_analysis,
				new Date()
			);

			return signal ? [signal] : [];
		});
	}

	/**
	 * Keeps a banned account's names.
	 *
	 * @param guildId The server.
	 * @param user The account.
	 */
	public static memberBanned(guildId: Snowflake, user: User): void {
		// A member who is still held is also known by their nickname here.
		const nickname = client.state.members.get(`${guildId}:${user.id}`)?.nickname;

		RiskManager._keep(guildId, "Keep a banned account's names.", context =>
			DetectionManager.departures.banned(context, {
				userId: user.id,
				names: [user.username, user.globalName, nickname].filter(
					(name): name is string => typeof name === "string" && name !== ""
				),
				avatar: user.avatar
			})
		);

		const { avatar } = user;

		if (!avatar) return;

		// The names are kept and compared already; the avatar's fingerprint follows.
		void ConfigManager.getGuildConfig(guildId).then(config => {
			const check = config.data.detection.risk_analysis.banned_name;

			if (
				check.enabled &&
				check.compare_avatars &&
				!RiskManager._banPrints.add(`${guildId}:${user.id}`, {
					guildId,
					userId: user.id,
					avatar
				})
			)
				RiskManager._unread(guildId);
		}, captureError);
	}

	/**
	 * Notes a lifted ban.
	 *
	 * @param guildId The server.
	 * @param userId The account.
	 */
	public static memberUnbanned(guildId: Snowflake, userId: Snowflake): void {
		RiskManager._keep(guildId, "Note a lifted ban.", context =>
			DetectionManager.departures.unbanned(context, userId)
		);
	}

	/**
	 * Notes a kick.
	 *
	 * @param guildId The server.
	 * @param userId The member.
	 */
	public static memberKicked(guildId: Snowflake, userId: Snowflake): void {
		RiskManager._keep(guildId, "Note a kick.", context =>
			DetectionManager.departures.kicked(context, userId)
		);
	}

	/**
	 * Tells of a member whose name matched an AutoMod name rule.
	 *
	 * @param member The member.
	 * @param rule The rule's name.
	 */
	public static nameRuleMatched(member: Member, rule: string): void {
		RiskManager._member(member, "name_rule", { rule: rule.slice(0, 100) });
	}

	/**
	 * Tells of a joiner join protection caught.
	 *
	 * @param member The member.
	 * @param why Which part caught them.
	 */
	public static joinCaught(member: Member, why: "screening" | "raid"): void {
		RiskManager._member(member, "join_screen", { why });
	}

	/**
	 * Sends a moderation catch as a risk signal.
	 *
	 * @param member The member.
	 * @param check The check.
	 * @param evidence What caught them.
	 */
	private static _member(
		member: Member,
		check: "name_rule" | "join_screen",
		evidence: Record<string, unknown>
	): void {
		RiskManager._run(
			member.guildId,
			"Send a moderation catch as a risk signal.",
			async config =>
				RiskManager._hears(config, check)
					? [
							{
								kind: riskKind(check),
								subject: {
									type: DetectionSubjectType.Member,
									id: member.id
								},
								confidence: 1,
								evidence,
								idempotencyKey: riskKey(
									check,
									member.id,
									new Date(),
									config.data.detection.risk_analysis.cooldown_minutes
								)
							}
						]
					: []
		);
	}

	/**
	 * Checks whether a check's signals would reach a running flow.
	 *
	 * @param config The server's configuration.
	 * @param check The check.
	 * @returns Whether they would.
	 */
	private static _hears(config: GuildConfig, check: RiskCheck): boolean {
		return hearsRiskCheck(config.data.detection, check, config.limit("detection_flows"));
	}

	/**
	 * Queues a joiner's avatar to be compared with banned members', where the server compares them
	 * and their names weren't found alike already. Telling of a name alike comes first, since
	 * reading an avatar takes longer.
	 *
	 * @param config The server's configuration.
	 * @param member The joiner.
	 * @param banned The banned members compared with.
	 * @param found What the join's checks found.
	 */
	private static _awaitAvatar(
		config: GuildConfig,
		member: Member,
		banned: readonly BannedName[],
		found: readonly SignalInput[]
	): void {
		const { avatar } = member.user;

		if (
			config.data.detection.risk_analysis.banned_name.compare_avatars &&
			avatar &&
			banned.some(entry => entry.print || entry.avatar === avatar) &&
			!found.some(signal => signal.kind === riskKind("banned_name")) &&
			!RiskManager._joinPrints.add(`${config.id}:${member.id}`, {
				guildId: config.id,
				member: riskMember(member)
			})
		)
			RiskManager._unread(config.id);
	}

	/**
	 * Compares a joiner's avatar with banned members': Discord's very same picture first, then
	 * fingerprints.
	 *
	 * @param guildId The server.
	 * @param member The joiner.
	 * @returns A promise that resolves once it's compared.
	 */
	private static async _compareAvatar(guildId: string, member: RiskMember): Promise<void> {
		const config = await ConfigManager.getGuildConfig(guildId);
		const settings = config.data.detection.risk_analysis;

		if (!RiskManager._hears(config, "banned_name") || !settings.banned_name.compare_avatars)
			return;

		const banned = await RiskManager._bannedNames(guildId);
		const now = new Date();
		let signal = bannedAvatarSignal(member, banned, settings, now);

		if (!signal && member.avatar && banned.some(entry => entry.print)) {
			const print = await RiskManager._print(config, member.id, member.avatar);

			signal = bannedAvatarSignal(member, banned, settings, now, print);
		}

		const found = signal;

		if (found)
			RiskManager._run(guildId, "Send an avatar like a banned member's.", async () => [
				found
			]);
	}

	/**
	 * Keeps a banned account's avatar fingerprint.
	 *
	 * @param ban The account and its avatar.
	 * @returns A promise that resolves once it's kept.
	 */
	private static async _printBan(ban: {
		guildId: string;
		userId: string;
		avatar: string;
	}): Promise<void> {
		const config = await ConfigManager.getGuildConfig(ban.guildId);
		const check = config.data.detection.risk_analysis.banned_name;

		if (!config.data.detection.enabled || !check.enabled || !check.compare_avatars) return;

		const print = await RiskManager._print(config, ban.userId, ban.avatar);

		if (!print) return;

		await DetectionManager.departures.printed(DetectionManager.context(config), {
			userId: ban.userId,
			avatar: ban.avatar,
			print
		});
		RiskManager._banned.delete(ban.guildId);
	}

	/**
	 * Reads an avatar's fingerprint, only with a working alert channel, as media is.
	 *
	 * @param config The server's configuration.
	 * @param userId The account.
	 * @param avatar The avatar's hash.
	 * @returns The fingerprint, or null.
	 */
	private static async _print(
		config: GuildConfig,
		userId: string,
		avatar: string
	): Promise<string | null> {
		const { webhook } = config.data.detection.alerts;
		const alerts = await AlertChannelManager.check(config.id, webhook);

		if (alerts.status === "paused")
			BotErrorManager.record({
				code: "detection_alert_channel",
				guildId: config.id,
				operation: "Compare a member's avatar.",
				channelId: webhook?.channel_id
			});

		if (alerts.status !== "ready") return null;

		try {
			return await RiskManager._avatars.print(userId, avatar);
		} catch {
			RiskManager._unread(config.id);

			return null;
		}
	}

	/**
	 * Tells the Error Log an avatar couldn't be compared.
	 *
	 * @param guildId The server.
	 */
	private static _unread(guildId: string): void {
		BotErrorManager.record({
			code: "detection_avatar_check",
			guildId,
			operation: "Compare a member's avatar."
		});
	}

	/**
	 * Gets a server's banned names, held a while since every join compares with them.
	 *
	 * @param guildId The server.
	 * @returns The names.
	 */
	private static _bannedNames(guildId: string): Promise<BannedName[]> {
		const now = Date.now();
		const held = RiskManager._banned.get(guildId);

		if (held && held.until > now) return held.names;

		const names = DetectionManager.departures.bannedNames(guildId).catch((error: unknown) => {
			RiskManager._banned.delete(guildId);
			throw error;
		});

		RiskManager._banned.delete(guildId);
		RiskManager._banned.set(guildId, { names, until: now + HELD_MS });

		const oldest = RiskManager._banned.keys().next();

		if (RiskManager._banned.size > MAX_HELD && !oldest.done)
			RiskManager._banned.delete(oldest.value);

		return names;
	}

	/**
	 * Runs checks for a server in the background and submits what they find.
	 *
	 * @param guildId The server.
	 * @param doing What's being done, for a report of a failure.
	 * @param checks Runs the checks.
	 */
	private static _run(
		guildId: string,
		doing: string,
		checks: (config: GuildConfig) => Promise<SignalInput[]>
	): void {
		void (async () => {
			const config = await ConfigManager.getGuildConfig(guildId);

			if (!config.data.detection.enabled) return;

			const found = await checks(config);

			PeakManager.sightSignals(guildId, found);

			const signals = found.filter(signal => {
				const check = riskCheckOf(signal.kind);

				return check !== null && RiskManager._hears(config, check);
			});

			if (signals.length)
				await DetectionManager.submit(
					guildId,
					{ source: SignalSource.Risk },
					{ signals }
				);
		})().catch((error: unknown) => {
			captureError(error, doing, { guildId });
		});
	}

	/**
	 * Changes what's kept of bans and kicks in the background, where a check needs it. What a
	 * check switched off left behind is swept up with maintenance.
	 *
	 * @param guildId The server.
	 * @param doing What's being done, for a report of a failure.
	 * @param change Makes the change.
	 */
	private static _keep(
		guildId: string,
		doing: string,
		change: (context: DetectionGuildContext) => Promise<void>
	): void {
		void (async () => {
			const config = await ConfigManager.getGuildConfig(guildId);
			const { detection } = config.data;
			const { banned_name: bannedName, quick_return: quickReturn } =
				detection.risk_analysis;

			if (!detection.enabled || (!bannedName.enabled && !quickReturn.enabled)) return;

			await change(DetectionManager.context(config));
			RiskManager._banned.delete(guildId);
		})().catch((error: unknown) => {
			captureError(error, doing, { guildId });
		});
	}
}

/**
 * Reads a member as Risk Analysis compares them.
 *
 * @param member The member.
 * @returns What's compared.
 */
function riskMember(member: Member): RiskMember {
	return {
		id: member.id,
		createdAt: member.user.createdAt.getTime(),
		names: [member.user.username, member.user.globalName, member.nickname],
		avatar: member.user.avatar
	};
}
