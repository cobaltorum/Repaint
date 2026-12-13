import { LabelBuilder, ModalBuilder, TextInputBuilder } from "@discordjs/builders";
import { MessageFlags, TextInputStyle, PermissionFlagsBits } from "@discordjs/core";
import {
	InfractionAction,
	DetectionActionType,
	DetectionCase,
	DetectionSubjectType,
	parseRecordId
} from "@repaint/database";
import { ResponseRenderResult } from "@repaint/responses";
import { ButtonInteraction, Member, StringSelectMenuInteraction } from "@repaint/discord-core";
import {
	rpcRequestCaseContent,
	rpcRequestConfirmAge,
	DashboardAccountLink,
	rpcRequestRemoveAccountLink,
	rpcRequestRemovePatternLinks,
	rpcRequestTestAltPattern,
	DashboardCaseList,
	DashboardPerson,
	DashboardQueueItem,
	rpcRequestCase,
	rpcRequestCases,
	rpcRequestFlag,
	DashboardTestCase,
	rpcRequestTestFlows,
	DASHBOARD_CASE_PUNISHMENTS,
	DashboardCasePunishment,
	DashboardPunishmentChoice,
	rpcRequestDeleteCaseMessages,
	rpcRequestMoveCase,
	rpcRequestPunishCaseMember,
	rpcRequestReviewCase,
	rpcRequestReviewPlan
} from "@repaint/dashboard-contracts";
import { RequestOutput, ResponseInput } from "@repaint/rpc";
import {
	findAltPatternProblem,
	namedAccounts,
	SimulatedAction,
	isReviewable
} from "@repaint/config";
import { compileRegex } from "@repaint/utils";
import {
	ReviewSurface,
	Reply,
	describeDeletion,
	describeRefusal,
	describeVerdict,
	ReadViewedCase,
	readFlagTarget,
	CaseViewer,
	agreeConfirmation,
	confirmKind,
	decideConfirmation,
	describeConfirmation,
	planVerdicts
} from "@lib/detection/Review.js";
import {
	PunishmentResult,
	ban,
	kick,
	mute,
	warn,
	PUNISHMENT_PERMISSIONS
} from "@lib/infractions/Punishments.js";
import { captureError, isDiscordNotFoundError } from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";
import { findMember, canReviewCases } from "@lib/detection/managers/Discord.js";
import {
	readAgeConfirmation,
	recordAgeConfirmation,
	withdrawAgeConfirmation,
	recordShownText,
	DashboardContext,
	DashboardError,
	plainResponse
} from "@lib/Dashboard.js";
import {
	answerCaseContent,
	CaseLookups,
	messageURL,
	CASE_PAGE_SIZE,
	describeCase,
	describeSummary,
	rememberLookups,
	withinTime
} from "@lib/detection/CaseBrowser.js";
import { canReadChannel, visibleChannelName } from "@lib/Permissions.js";
import { byModerator, AuditLog } from "@lib/AuditLog.js";
import { otherAccount } from "@lib/detection/AltLinks.js";
import { isBanned, AltLinkManager } from "@lib/detection/managers/AltLinkManager.js";
import { readPluginLines } from "@lib/plugins/Cases.js";
import { QueueEntry, describeBanRequestSummary, describeReportSummary } from "@lib/Queue.js";
import { MOVE_REFUSAL_TEXT } from "@lib/detection/Cases.js";

/**
 * A punishment a moderator can give a case's member.
 */
export type CasePunishmentAction = "Warn" | "Mute" | "Kick" | "Ban";

/**
 * What a moderator asked to give a case's member.
 */
export interface CasePunishment {
	/** The server. */
	readonly guildId: string;

	/** The case. */
	readonly caseId: number;

	/** The moderator, as they are now. */
	readonly executor: Member;

	/** The punishment. */
	readonly action: CasePunishmentAction;

	/** Why, if they said. */
	readonly reason: string | null;

	/** How long, if they said. A kick takes none. */
	readonly expiration: string | null;

	/** The server's configuration. */
	readonly config: GuildConfig;

	/** Where they asked from. */
	readonly surface: ReviewSurface;
}

/**
 * How punishing a case's member went.
 *
 * - `refused`: it wasn't tried, and why.
 * - `ran`: the punishment's own checks ran, and it was given where `isPunished` says so.
 */
export type CasePunishmentOutcome =
	| { readonly status: "refused"; readonly reply: Reply }
	| {
			readonly status: "ran";
			readonly response: PunishmentResult["response"];
			readonly isPunished: boolean;
	  };

/**
 * What a moderator is told when a punishment can't reach a member who left.
 */
const LEFT_REPLY: Reply = {
	isDone: false,
	text: "They've left the server, so only a ban can reach them."
};

/**
 * What a case's alert can ask for: a verdict, deleting its messages, or punishing its member.
 */
export type DetectionCaseActionKind =
	| { readonly kind: "confirm" | "dismiss" | "delete" }
	| {
			readonly kind: "punish";
			readonly action: "Warn" | "Mute" | "Kick" | "Ban";
	  };

/**
 * Runs one action from a case's alert. Who may is checked by the review, when they click.
 *
 * @param interaction The button or dropdown interaction.
 * @param config The guild's configuration.
 * @param target The case's ID, as the custom ID carried it.
 * @param request What was asked for.
 * @returns The reply, or null after opening a form.
 */
export async function executeDetectionCaseAction(
	interaction: ButtonInteraction<"guild"> | StringSelectMenuInteraction<"guild">,
	config: GuildConfig,
	target: string,
	request: DetectionCaseActionKind
): Promise<ResponseRenderResult | null> {
	const { review } = DetectionManager.delivery;
	const caseId = parseRecordId(target);

	if (caseId === null) throw new Error(`Unknown case "${target}".`);

	if (request.kind === "punish") {
		const check = await review.checkPunishment(
			interaction.guildId,
			interaction.member,
			caseId,
			request.action
		);

		if (check.status === "refused")
			return renderDetectionReply(config, describeRefusal(check.reason));

		await client.createModal(interaction, punishmentModal(config, caseId, request.action));

		return null;
	}

	await client.deferInteractionReply(interaction, { flags: MessageFlags.Ephemeral });

	if (request.kind === "delete") {
		const outcome = await review.deleteMessages(
			interaction.guildId,
			interaction.member,
			caseId
		);

		return renderDetectionReply(config, describeDeletion(outcome));
	}

	const outcome = await review.verdict(
		interaction.guildId,
		interaction.member,
		caseId,
		request.kind
	);

	return renderDetectionReply(config, describeVerdict(outcome, request.kind));
}

/**
 * Punishes a case's member as the moderator, from an alert or the dashboard, through the same
 * checks as the punishment's command, and records it on the case. The moderator is checked again,
 * since their permissions or the case may have changed since they asked.
 *
 * @param data The punishment, who gives it, and where from.
 * @returns How it went.
 */
export async function punishCaseMember(data: CasePunishment): Promise<CasePunishmentOutcome> {
	const { guildId, caseId, executor, action, reason, config, surface } = data;
	const { review } = DetectionManager.delivery;
	const check = await review.checkPunishment(guildId, executor, caseId, action, surface);

	if (check.status === "refused")
		return { status: "refused", reply: describeRefusal(check.reason) };

	const member = await findMember(guildId, check.memberId);

	if (!member && action !== InfractionAction.Ban)
		return { status: "refused", reply: LEFT_REPLY };

	const expiration = action === InfractionAction.Kick ? null : data.expiration;
	const options = { executor, reason, config };
	let result: PunishmentResult;

	if (action === InfractionAction.Ban)
		result = await ban({
			...options,
			expiration,
			target: member ?? (await client.fetchUser(check.memberId))
		});
	else if (!member) return { status: "refused", reply: LEFT_REPLY };
	else if (action === InfractionAction.Mute)
		result = await mute({ ...options, expiration, target: member });
	else if (action === InfractionAction.Warn)
		result = await warn({ ...options, expiration, target: member });
	else result = await kick({ ...options, target: member });

	if (result.infraction)
		await review
			.recordPunishment(guildId, executor.id, caseId, action, surface)
			// The punishment happened, so its own reply still goes out.
			.catch((error: unknown) => {
				captureError(error, "Could not record a punishment on its case.", {
					guild_id: guildId
				});
			});

	return { status: "ran", response: result.response, isPunished: result.infraction !== null };
}

/**
 * Renders what a moderator is told after using a case's alert, in the server's own responses.
 *
 * @param config The guild's configuration.
 * @param reply What to tell them.
 * @returns The rendered reply.
 */
export function renderDetectionReply(config: GuildConfig, reply: Reply): ResponseRenderResult {
	return config.render(reply.isDone ? "detection.reply_done" : "detection.reply_refused", {
		detection_reply: reply.text
	});
}

/**
 * Builds the form that asks how to punish a case's member, as the report form does.
 *
 * @param config The guild's configuration.
 * @param caseId The case.
 * @param action The punishment.
 * @returns The modal.
 */
function punishmentModal(
	config: GuildConfig,
	caseId: number,
	action: "Warn" | "Mute" | "Kick" | "Ban"
) {
	const reasonInput = new TextInputBuilder()
		.setCustomId("reason")
		.setStyle(TextInputStyle.Paragraph)
		.setRequired(config.requiresReason(action))
		.setMaxLength(1_024)
		.setPlaceholder("Why is this action being taken?");
	const labels = [new LabelBuilder().setLabel("Reason").setTextInputComponent(reasonInput)];

	if (action !== InfractionAction.Kick) {
		const defaultExpiration = config.defaultExpirationFor(action);
		const expirationInput = new TextInputBuilder()
			.setCustomId("expiration")
			.setStyle(TextInputStyle.Short)
			.setRequired(action === InfractionAction.Mute && defaultExpiration === null)
			.setMaxLength(32)
			.setPlaceholder(
				(defaultExpiration
					? `Default: ${defaultExpiration}`
					: action === InfractionAction.Mute
						? "For example: 30m"
						: "Permanent, or for example: 7d"
				).slice(0, 100)
			);

		labels.unshift(
			new LabelBuilder().setLabel("Duration").setTextInputComponent(expirationInput)
		);
	}

	return new ModalBuilder()
		.setCustomId(`detection-punish:${action}:${caseId}`)
		.setTitle(`${action} Flagged Member`)
		.addLabelComponents(...labels)
		.toJSON();
}

/**
 * Says whether the signed-in user has confirmed their age. It takes no server.
 *
 * @param userId The signed-in user.
 * @returns When they confirmed, or null.
 */
export async function getAgeConfirmation(userId: string): Promise<{ confirmedAt: number | null }> {
	const confirmedAt = await readAgeConfirmation(database, userId);

	return { confirmedAt: confirmedAt?.getTime() ?? null };
}

/**
 * Records the viewer's own confirmation. Nobody can confirm for another, since the record is
 * always the signed-in user's.
 *
 * @param context The authorized guild and viewer.
 * @param request The version of the wording they were shown.
 * @returns When they confirmed.
 * @throws DashboardError When they were shown wording that has since changed.
 */
export async function confirmAge(
	{ actor }: DashboardContext,
	{ version }: RequestOutput<typeof rpcRequestConfirmAge>
): Promise<ResponseInput<typeof rpcRequestConfirmAge>> {
	const confirmedAt = await recordAgeConfirmation(database, actor, version, new Date());

	if (!confirmedAt)
		throw new DashboardError("The wording has changed. Reload the page and read it again.");

	return { confirmedAt: confirmedAt.getTime() };
}

/**
 * Withdraws the signed-in user's own confirmation. It takes no server.
 *
 * @param userId The signed-in user.
 * @returns That they no longer have one.
 */
export async function withdrawAge(userId: string): Promise<{ confirmedAt: null }> {
	await withdrawAgeConfirmation(database, userId);

	return { confirmedAt: null };
}

/**
 * Sends a viewer the flagged text of one case that they may see: only once they've confirmed their
 * age, and only from channels they can read as they are now. What's sent is noted, so a full
 * confirmation from the dashboard can rely on it.
 *
 * @param context The authorized guild and viewer.
 * @param request The case.
 * @returns The text they may see, or why there's none.
 */
export async function getCaseContent(
	context: DashboardContext,
	{ caseId }: RequestOutput<typeof rpcRequestCaseContent>
): Promise<ResponseInput<typeof rpcRequestCaseContent>> {
	const answer = await answerCaseContent(
		database,
		context.actor,
		readViewedCase(context, caseId)
	);

	// Noted before the reply leaves, so a viewer is never refused for what they were just sent.
	if (answer.status === "shown")
		await recordShownText(
			context.guild.id,
			caseId,
			context.actor,
			answer.signals.flatMap(signal => (signal.text === null ? [] : [signal.id]))
		);

	return answer;
}

/**
 * Makes what reads a case with its content for a viewer, and the rules for what they may see.
 *
 * @param context The authorized guild and viewer.
 * @param caseId The case.
 * @returns The reader, which gives null when there's no such case.
 */
export function readViewedCase(
	{ guild, actor, config }: DashboardContext,
	caseId: number
): ReadViewedCase {
	return async () => {
		const found = await DetectionManager.readCaseWithContent(config, caseId);

		if (!found) return null;

		// Read from Discord, so a role taken away a moment ago counts.
		const viewer = await fetchViewer(guild.id, actor);

		return {
			detail: found.detail,
			rules: {
				contentCutoff: found.contentCutoff,
				canRead: channelId => canReadChannel(guild.id, channelId, viewer)
			}
		};
	};
}

/**
 * Gets the viewer as Discord has them now.
 *
 * @param guildId The server.
 * @param viewerId The viewer.
 * @returns The member.
 * @throws DashboardError When they've left the server.
 */
export function fetchViewer(guildId: string, viewerId: string): Promise<Member> {
	return client.fetchGuildMember(guildId, viewerId, { force: true }).catch((error: unknown) => {
		if (isDiscordNotFoundError(error)) throw new DashboardError("You left this server.");
		throw error;
	});
}

/**
 * Lists the accounts linked to a member, where the viewer can read the channel each link came
 * from. Whether each is banned is told only to a viewer who may see the server's bans.
 *
 * @param guildId The server.
 * @param lookups Names and sight, as the viewer may be told them.
 * @param accountId The member.
 * @returns The links.
 */
export async function readAccountLinks(
	guildId: string,
	lookups: CaseLookups,
	accountId: string
): Promise<DashboardAccountLink[]> {
	const links = await AltLinkManager.store.of(guildId, accountId);
	const seesBans = lookups.seesBans?.() === true;
	const shown = await Promise.all(
		links.map(async link => {
			if ((await lookups.canRead?.(link.channel_id)) !== true) return null;

			const other = otherAccount(link, accountId);

			return {
				id: link.id,
				account: await lookups.person(other),
				pattern: link.pattern_name,
				channel: await lookups.channel(link.channel_id),
				messageUrl: messageURL(guildId, link.channel_id, link.message_id),
				linkedAt: link.created_at.getTime(),
				isBanned: seesBans ? await isBanned(guildId, other).catch(() => null) : null
			};
		})
	);

	return shown.filter(link => link !== null);
}

/**
 * Removes one link as the viewer, where they can read the channel it came from.
 *
 * @param context The authorized guild and viewer.
 * @param request The link.
 * @returns What happened, in words.
 */
export async function removeAccountLink(
	{ guild, actor }: DashboardContext,
	{ linkId }: RequestOutput<typeof rpcRequestRemoveAccountLink>
): Promise<ResponseInput<typeof rpcRequestRemoveAccountLink>> {
	const viewer = await fetchViewer(guild.id, actor);
	const link = await AltLinkManager.store.find(guild.id, linkId);

	// The same words for a link they may not see as for one that isn't there.
	if (!link || !(await canReadChannel(guild.id, link.channel_id, viewer)))
		return { done: false, message: "There's no such link." };

	await AltLinkManager.store.remove(guild.id, { linkId });
	AuditLog.record({
		guildId: guild.id,
		action: "link_removed",
		actor: byModerator(viewer.id),
		targetId: link.first_id,
		note: `And ${link.second_id}, linked by "${link.pattern_name}"`
	});

	return { done: true, message: "Removed the link." };
}

/**
 * Removes every link one alt pattern made.
 *
 * @param context The authorized guild and viewer.
 * @param request The pattern.
 * @returns What happened, in words.
 */
export async function removePatternLinks(
	{ guild, actor }: DashboardContext,
	{ patternId }: RequestOutput<typeof rpcRequestRemovePatternLinks>
): Promise<ResponseInput<typeof rpcRequestRemovePatternLinks>> {
	const count = await AltLinkManager.store.remove(guild.id, { patternId });

	if (count)
		AuditLog.record({
			guildId: guild.id,
			action: "link_removed",
			actor: byModerator(actor),
			count,
			note: "Every link one alt pattern made"
		});

	return { done: true, message: count === 1 ? "Removed 1 link." : `Removed ${count} links.` };
}

/**
 * Runs an unsaved alt pattern over pasted text. Nothing is kept.
 *
 * @param context The authorized guild and viewer.
 * @param request The pattern and the text.
 * @returns What it found.
 */
export async function testAltPattern(
	{ actor }: DashboardContext,
	{ pattern, text }: RequestOutput<typeof rpcRequestTestAltPattern>
): Promise<ResponseInput<typeof rpcRequestTestAltPattern>> {
	const problem = findAltPatternProblem([{ name: "this one", pattern }]);

	if (problem) return { status: "invalid", problem };

	const found = compileRegex(pattern).captures(text);

	if (!found) return { status: "no_match" };

	// The pasted text is taken as someone else's, so the viewer is the sender left out.
	return { status: "matched", accounts: namedAccounts(found, actor) };
}

/**
 * How long one reply spends asking Discord for names, in milliseconds. A member who left takes two
 * requests to name, and a list can hold many, so names still unknown by then show as IDs.
 */
const NAME_TIME_MS = 4_000;

/**
 * Lists a page of the Queue or of every case for the moderation dashboard.
 *
 * @param context The authorized guild and viewer.
 * @param request What to list.
 * @returns The page, without any flagged or reported content.
 */
export async function getCases(
	context: DashboardContext,
	{ query }: RequestOutput<typeof rpcRequestCases>
): Promise<ResponseInput<typeof rpcRequestCases>> {
	const { config } = context;
	const { page, flows, queue, waiting } = await DetectionManager.browseCases(config, query);
	const lookups = await createLookups(context);

	return {
		items: await Promise.all(page.entries.map(entry => describeEntry(lookups, entry))),
		total: page.total,
		page: page.page,
		pageSize: CASE_PAGE_SIZE,
		flows,
		queue: describeQueueFill(config, queue, waiting),
		flagFlows: config.data.detection.enabled
			? config.data.detection.flows
					.slice(0, config.limit("detection_flows"))
					.filter(flow => flow.enabled)
					.map(flow => ({ id: flow.id, name: flow.name }))
			: []
	};
}

/**
 * Says how full each kind of waiting item's limit is.
 *
 * @param config The server's configuration.
 * @param queue The open cases and their limit.
 * @param waiting The waiting member reports and ban requests.
 * @returns How full each is.
 */
export function describeQueueFill(
	config: GuildConfig,
	queue: { readonly openCount: number; readonly limit: number },
	waiting: { readonly reports: number; readonly banRequests: number }
): DashboardCaseList["queue"] {
	return {
		cases: { open: queue.openCount, limit: queue.limit },
		reports: { open: waiting.reports, limit: config.limit("open_message_reports") },
		banRequests: { open: waiting.banRequests, limit: config.limit("pending_ban_requests") }
	};
}

/**
 * Reads one of the server's cases for the moderation dashboard.
 *
 * @param context The authorized guild and viewer.
 * @param request The case.
 * @returns The case without any flagged content, or null when the server has no such case.
 */
export async function getCaseDetail(
	context: DashboardContext,
	{ caseId }: RequestOutput<typeof rpcRequestCase>
): Promise<ResponseInput<typeof rpcRequestCase>> {
	const found = await DetectionManager.readCase(context.guild.id, caseId);

	if (!found) return null;

	const lookups = await createLookups(context);
	const memberId = found.detail.case.member_id;
	const [described, links] = await Promise.all([
		describeCase(lookups, found.detail, found.alert, new Date()),
		memberId ? readAccountLinks(context.guild.id, lookups, memberId) : []
	]);

	return { ...described, links };
}

/**
 * Describes one row of a list.
 *
 * @param lookups Names what it mentions.
 * @param entry The row.
 * @returns The row as the dashboard shows it.
 */
export async function describeEntry(
	lookups: CaseLookups,
	entry: QueueEntry
): Promise<DashboardQueueItem> {
	switch (entry.kind) {
		case "case":
			return {
				kind: "case",
				...(await describeSummary(lookups, entry.row, entry.row.sources))
			};
		case "report":
			return describeReportSummary(lookups, entry.row);
		case "ban_request":
			return describeBanRequestSummary(lookups, entry.row);
	}
}

/**
 * Names what a reply mentions, as this viewer may be told it. A channel is named only where they
 * can see it in Discord, as they are now.
 *
 * @param context The authorized guild and viewer.
 * @returns The lookups.
 */
export async function createLookups({
	guild,
	actor,
	config
}: DashboardContext): Promise<CaseLookups> {
	const viewer: Member = await client
		.fetchGuildMember(guild.id, actor)
		.catch((error: unknown) => {
			if (isDiscordNotFoundError(error)) throw new DashboardError("You left this server.");
			throw error;
		});

	const namesUntil = Date.now() + NAME_TIME_MS;

	return rememberLookups({
		kindLabel: kind => DetectionManager.kindName(config, kind),
		pluginLines: signals => readPluginLines(database, guild.id, signals),
		person: userId =>
			withinTime(readPerson(guild.id, userId), namesUntil - Date.now(), {
				id: userId,
				name: null,
				username: null
			}),
		channel: async channelId => ({
			id: channelId,
			name: visibleChannelName(guild.id, channelId, viewer)
		}),
		canRead: channelId => canReadChannel(guild.id, channelId, viewer),
		seesBans: () =>
			viewer.permissions.has(PermissionFlagsBits.BanMembers) ||
			viewer.permissions.has(PermissionFlagsBits.Administrator)
	});
}

/**
 * Gets a member's names, or a former member's. A name Discord can't give is left out.
 *
 * @param guildId The server.
 * @param userId The user.
 * @returns Their names.
 */
async function readPerson(guildId: string, userId: string): Promise<DashboardPerson> {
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
		if (!isDiscordNotFoundError(error))
			captureError(error, "Could not name a member in a case.", { guild_id: guildId });

		return { id: userId, name: null, username: null };
	}
}

/**
 * Why a flag was refused, in words.
 */
const REFUSALS = {
	off: "AI Auto Moderation is off.",
	no_flow: "That flow isn't running.",
	queue_full: "The case queue is full. Review some cases first.",
	storage_full: "AI Auto Moderation's storage is full.",
	rejected: "That couldn't be flagged."
} as const;

/**
 * Flags a member, or one of their messages the viewer can read, to a flow. It opens or joins a
 * case there that waits for review, and goes in the audit log.
 *
 * @param context The authorized guild, viewer, and configuration.
 * @param request The flow, what to flag, and why.
 * @returns How it went.
 */
export async function flag(
	{ guild, actor, config }: DashboardContext,
	{ flowId, target, reason }: RequestOutput<typeof rpcRequestFlag>
): Promise<ResponseInput<typeof rpcRequestFlag>> {
	const viewer = await fetchViewer(guild.id, actor);

	if (!canReviewCases(viewer, config))
		return { done: false, message: "Only AI Auto Moderation's reviewers can flag." };

	const named = readFlagTarget(target);

	if (!named) return { done: false, message: "Enter a member's ID or a message's link." };

	const found = await readTarget(guild.id, viewer, named);

	if (!found) {
		// The same words for a channel that isn't theirs to read as for one that isn't here.
		return named.type === "member"
			? { done: false, message: "Discord has no such user." }
			: { done: false, message: "That message isn't one you can read in this server." };
	}

	const trimmed = reason?.trim() || null;
	const result = await DetectionManager.flag(guild.id, {
		flowId,
		moderatorId: viewer.id,
		memberId: found.memberId,
		message: found.message,
		reason: trimmed
	});

	if (result.status !== "flagged") return { done: false, message: REFUSALS[result.status] };

	AuditLog.record({
		guildId: guild.id,
		action: "case_flagged",
		actor: byModerator(viewer.id),
		targetId: found.memberId,
		channelId: found.message?.channelId ?? null,
		reference: { type: "case", id: result.caseId },
		// A reason about a message stays on the case, where only those who can read it see it.
		note: (!found.message && trimmed) || "From the dashboard"
	});

	return { done: true, message: "Flagged. The case waits for review." };
}

/**
 * Finds what a moderator named, as far as they may read it.
 *
 * @param guildId The server.
 * @param viewer The moderator.
 * @param named What they named.
 * @returns The member, and the message where one was named, or null where it can't be read.
 */
async function readTarget(
	guildId: string,
	viewer: Awaited<ReturnType<typeof fetchViewer>>,
	named: NonNullable<ReturnType<typeof readFlagTarget>>
): Promise<{
	readonly memberId: string;
	readonly message: { readonly id: string; readonly channelId: string } | null;
} | null> {
	if (named.type === "member") {
		const user = await client.fetchUser(named.userId).catch((error: unknown) => {
			if (isDiscordNotFoundError(error)) return null;

			throw error;
		});

		return user ? { memberId: user.id, message: null } : null;
	}

	if (named.guildId !== guildId) return null;
	if (!(await canReadChannel(guildId, named.channelId, viewer))) return null;

	const message = await client
		.fetchChannelMessage(named.channelId, named.messageId)
		.catch((error: unknown) => {
			if (isDiscordNotFoundError(error)) return null;

			throw error;
		});

	return message
		? {
				memberId: message.author.id,
				message: { id: named.messageId, channelId: named.channelId }
			}
		: null;
}

/**
 * How many of the highest scoring cases a test shows.
 */
const SHOWN_CASES = 25;

/**
 * Tests unsaved AI Auto Moderation settings over the server's stored signals. Every flow is
 * tested together, as routes between them matter, and nothing is changed.
 *
 * @param context The authorized guild, viewer, and configuration.
 * @param request The unsaved settings, as JSON.
 * @returns What the flows would have done, or why the settings can't be tested.
 */
export async function testFlows(
	context: DashboardContext,
	{ detection }: RequestOutput<typeof rpcRequestTestFlows>
): Promise<ResponseInput<typeof rpcRequestTestFlows>> {
	const result = await DetectionManager.testFlows(context.config, detection);

	if (result.status === "invalid") return result;

	const lookups = await createLookups(context);
	const { cases, ignored, routed, refused } = result.simulation;
	const shown = [...cases].sort((first, second) => second.peakScore - first.peakScore);

	return {
		status: "ran",
		signals: result.signals,
		days: context.config.limit("signal_retention_days"),
		cases: await Promise.all(
			shown.slice(0, SHOWN_CASES).map(async (found): Promise<DashboardTestCase> => ({
				flowName: found.flowName,
				subject: {
					type: found.subject.type,
					id: found.subject.id,
					member: found.subject.memberId
						? await lookups.person(found.subject.memberId)
						: null,
					channel: null
				},
				peakScore: found.peakScore,
				levelScore: found.levelScore,
				status: found.status,
				isEscalated: found.isEscalated,
				isUnread: found.isUnread,
				actions: found.actions.map(describeAction)
			}))
		),
		totals: {
			cases: cases.length,
			acted: cases.filter(found => found.status === "acted").length,
			waiting: cases.filter(found => found.status === "waiting").length,
			ignored,
			routed,
			refused
		}
	};
}

/**
 * Says what one action would have done.
 *
 * @param action The action.
 * @returns The words, such as "Mute for 1h, proposed".
 */
function describeAction(action: SimulatedAction): string {
	const punishment = typeof action.params.action === "string" ? action.params.action : null;
	const duration = typeof action.params.duration === "string" ? action.params.duration : null;
	const what =
		action.type === DetectionActionType.Infraction
			? [punishment, duration].filter(Boolean).join(" for ")
			: action.type === DetectionActionType.DeleteContent
				? "Delete messages"
				: action.type === DetectionActionType.AskJev
					? `Ask Jev about ${String(action.params.signal)}`
					: action.type;

	return action.isProposed ? `${what}, proposed` : what;
}

/**
 * Says what each thing the viewer can do to a case would do, without changing anything. Asking
 * shows nothing, so it never counts toward a full confirmation.
 *
 * @param context The authorized guild and viewer.
 * @param request The case.
 * @returns The plan, or why there's none.
 */
export async function getReviewPlan(
	context: DashboardContext,
	{ caseId }: RequestOutput<typeof rpcRequestReviewPlan>
): Promise<ResponseInput<typeof rpcRequestReviewPlan>> {
	const { guild, actor, config } = context;
	const viewer = await fetchViewer(guild.id, actor);

	if (!canReviewCases(viewer, config)) return { status: "not_reviewer" };

	const found = await DetectionManager.readCase(guild.id, caseId);

	if (!found) return { status: "not_found" };
	if (!isReviewable(found.detail.case.status)) return { status: "closed" };

	const caseViewer: CaseViewer = { guildId: guild.id, caseId, viewerId: actor };
	const confirmation = await decideConfirmation(
		database,
		caseViewer,
		readViewedCase(context, caseId)
	);

	if (!confirmation) return { status: "not_found" };

	const verdicts = await planVerdicts(database, caseViewer, confirmation);
	const memberId = found.detail.case.member_id;
	const messages = new Set(
		found.detail.signals
			.filter(signal => signal.subject_type === DetectionSubjectType.Message)
			.map(signal => signal.subject_id)
	);

	return {
		status: "ready",
		confirm: {
			kind: confirmKind(confirmation),
			note: describeConfirmation(confirmation),
			runs: verdicts.runs,
			dropped: verdicts.dropped
		},
		dismiss: { undoes: verdicts.undoes, cancels: verdicts.cancels },
		messages: messages.size,
		punishments: memberId
			? await describePunishments(guild.id, viewer, memberId, config)
			: [],
		moveTargets: moveTargets(context, found.detail.case)
	};
}

/**
 * Moves an open case to another flow as the viewer. Nothing is done to the member, and the case it
 * becomes waits for review.
 *
 * @param context The authorized guild and viewer.
 * @param request The case and the flow.
 * @returns How it went.
 */
export async function moveCase(
	context: DashboardContext,
	{ caseId, flowId }: RequestOutput<typeof rpcRequestMoveCase>
): Promise<ResponseInput<typeof rpcRequestMoveCase>> {
	const { guild, actor, config } = context;
	const viewer = await fetchViewer(guild.id, actor);

	if (!canReviewCases(viewer, config))
		return { done: false, message: "Only AI Auto Moderation's reviewers can move cases." };

	const moved = await DetectionManager.moveCase(guild.id, {
		caseId,
		flowId,
		moderatorId: viewer.id
	});

	switch (moved.status) {
		case "not_found":
			return { done: false, message: "This case no longer exists." };
		case "already_closed":
			return { done: false, message: "This case was already reviewed." };
		case "refused":
			return {
				done: false,
				message: `The case stays where it is: ${MOVE_REFUSAL_TEXT[moved.why] ?? "it couldn't be moved"}.`
			};
		case "moved":
			AuditLog.record({
				guildId: guild.id,
				action: "case_moved",
				actor: byModerator(viewer.id),
				targetId: moved.memberId,
				reference: { type: "case", id: moved.caseId },
				note: "From the dashboard"
			});

			return { done: true, message: "The case moved, and waits for review there." };
	}
}

/**
 * Lists the flows an open case could move to: running ones that gather cases as its flow does.
 *
 * @param context The authorized guild and its configuration.
 * @param row The case.
 * @returns The flows.
 */
function moveTargets(
	{ config }: DashboardContext,
	row: DetectionCase
): { readonly id: string; readonly name: string }[] {
	const { flows } = config.data.detection;
	const gathers = flows.find(flow => flow.id === row.flow_id)?.case_subject;

	return flows
		.slice(0, config.limit("detection_flows"))
		.filter(
			flow =>
				flow.enabled &&
				flow.id !== row.flow_id &&
				(!gathers || flow.case_subject === gathers)
		)
		.map(flow => ({ id: flow.id, name: flow.name }));
}

/**
 * Confirms a case, or marks it a false positive, as the viewer. Confirming runs what the viewer was
 * told it would, and is refused when that has changed.
 *
 * @param context The authorized guild and viewer.
 * @param request The case, the verdict, and what confirming was said to be.
 * @returns How it went.
 */
export async function reviewCase(
	context: DashboardContext,
	{ caseId, verdict, expected }: RequestOutput<typeof rpcRequestReviewCase>
): Promise<ResponseInput<typeof rpcRequestReviewCase>> {
	const { guild, actor } = context;
	const viewer = await fetchViewer(guild.id, actor);
	const { review } = DetectionManager.delivery;

	if (verdict === "dismiss")
		return toReply(
			describeVerdict(await review.verdict(guild.id, viewer, caseId, verdict), verdict)
		);

	const decided = await decideConfirmation(
		database,
		{ guildId: guild.id, caseId, viewerId: actor },
		readViewedCase(context, caseId)
	);
	const agreed = agreeConfirmation(decided, expected);

	if ("refusal" in agreed) return { done: false, message: agreed.refusal };

	const outcome = await review.verdict(guild.id, viewer, caseId, verdict, agreed.confirmation);

	return toReply(describeVerdict(outcome, verdict));
}

/**
 * Deletes a case's flagged messages as the viewer, where they and Repaint may.
 *
 * @param context The authorized guild and viewer.
 * @param request The case.
 * @returns How it went.
 */
export async function deleteCaseMessages(
	{ guild, actor }: DashboardContext,
	{ caseId }: RequestOutput<typeof rpcRequestDeleteCaseMessages>
): Promise<ResponseInput<typeof rpcRequestDeleteCaseMessages>> {
	const viewer = await fetchViewer(guild.id, actor);
	const outcome = await DetectionManager.delivery.review.deleteMessages(
		guild.id,
		viewer,
		caseId,
		"dashboard"
	);

	return toReply(describeDeletion(outcome));
}

/**
 * Punishes a case's member as the viewer, through the same checks as the punishment's command.
 *
 * @param context The authorized guild and viewer.
 * @param request The case, the punishment, and its reason and duration.
 * @returns How it went, in plain words.
 */
export async function punishCaseMemberFromDashboard(
	{ guild, actor, config }: DashboardContext,
	{ caseId, action, reason, duration }: RequestOutput<typeof rpcRequestPunishCaseMember>
): Promise<ResponseInput<typeof rpcRequestPunishCaseMember>> {
	const outcome = await punishCaseMember({
		guildId: guild.id,
		caseId,
		executor: await fetchViewer(guild.id, actor),
		action,
		reason: reason?.trim() || null,
		expiration: duration?.trim() || null,
		config,
		surface: "dashboard"
	});

	if (outcome.status === "refused") return toReply(outcome.reply);

	return { done: outcome.isPunished, message: plainResponse(outcome.response) };
}

/**
 * Says which punishments the viewer may give a member now, and why not where they can't.
 *
 * @param guildId The server.
 * @param viewer The viewer.
 * @param memberId The member to be punished.
 * @param config The server's configuration.
 * @returns A choice for each punishment.
 */
export async function describePunishments(
	guildId: string,
	viewer: Member,
	memberId: string,
	config: GuildConfig
): Promise<DashboardPunishmentChoice[]> {
	const isMember = (await findMember(guildId, memberId)) !== null;

	return DASHBOARD_CASE_PUNISHMENTS.map(action => ({
		action,
		blocked: punishmentBlocker(action, viewer, config, isMember),
		needsReason: config.requiresReason(action),
		takesDuration: action !== InfractionAction.Kick,
		defaultDuration:
			action === InfractionAction.Kick ? null : config.defaultExpirationFor(action)
	}));
}

/**
 * Says what stops the viewer giving a punishment, as the review would refuse it.
 *
 * @param action The punishment.
 * @param viewer The viewer.
 * @param config The server's configuration.
 * @param isMember Whether the case's member is still in the server.
 * @returns Why not, or null when nothing does.
 */
function punishmentBlocker(
	action: DashboardCasePunishment,
	viewer: Member,
	config: GuildConfig,
	isMember: boolean
): string | null {
	const permission = PUNISHMENT_PERMISSIONS[action];

	if (!config.isCommandEnabled(action.toLowerCase())) return "Its command is turned off.";
	if (permission && !viewer.permissions.has(permission.flag))
		return `You need the ${permission.name} permission.`;

	return isMember || action === InfractionAction.Ban
		? null
		: "They've left the server, so only a ban can reach them.";
}

/**
 * Turns a reply into what the dashboard is told.
 *
 * @param reply The reply.
 * @returns The dashboard's reply.
 */
function toReply(reply: Reply): { done: boolean; message: string } {
	return { done: reply.isDone, message: reply.text };
}
