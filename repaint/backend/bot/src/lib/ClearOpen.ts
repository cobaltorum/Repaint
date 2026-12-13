import { ButtonStyle, ComponentType } from "@discordjs/core";
import { BanRequestStatus, MessageReportStatus } from "@repaint/database";
import {
	ResponseBody,
	ResponseRenderResult,
	createExecutorMemberVariables,
	withControlRows
} from "@repaint/responses";
import { Member } from "@repaint/discord-core";
import { BanRequestManager, BanRequestReviewAction } from "@lib/BanRequests.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";
import { MessageReportReviewAction } from "@lib/reports/Reports.js";
import { database } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";

/** How long a confirmation can be answered, in milliseconds. */
const PROMPT_LIFETIME_MS = 60_000;

/** What can be cleared: every open message report, or every open ban request. */
export type ClearKind = "reports" | "ban_requests";

/**
 * Edits a sent confirmation.
 */
type PromptEditor = (body: ResponseBody) => Promise<unknown>;

/**
 * A clear waiting for its member to confirm or cancel it.
 */
interface PendingClear {
	readonly kind: ClearKind;
	readonly executor: Member;
	readonly config: GuildConfig;
	readonly count: number;
}

/**
 * Clears every open message report or ban request at once, after a confirmation, for servers
 * stuck at their open limit. Each one is disregarded the way a reviewer's Disregard does it.
 */
export class ClearOpen {
	/**
	 * Clears waiting for confirmation, by the ID of the command that asked for them.
	 */
	private static readonly _pending = new Map<string, PendingClear>();

	/**
	 * Asks to confirm clearing everything open of a kind, or says there's nothing open.
	 *
	 * @param data The ID of the command that asked, who asked, what to clear, the guild's
	 * configuration, and how to send the confirmation, which gives back how to edit it.
	 * @returns What to reply, or null once the confirmation is sent.
	 */
	public static async prompt(data: {
		promptId: string;
		executor: Member;
		kind: ClearKind;
		config: GuildConfig;
		send: (body: ResponseBody) => Promise<PromptEditor>;
	}): Promise<ResponseRenderResult | null> {
		const { promptId, executor, kind, config } = data;
		const count = (await openIds(kind, executor.guildId)).length;

		if (!count)
			return config.render(`clear_${kind}.none`, createExecutorMemberVariables(executor));

		const pending: PendingClear = { kind, executor, config, count };
		const response = config.render(`clear_${kind}.confirm`, variables(pending));

		if (response.status !== "ready") return response;

		// Remembered before sending, so a press that comes at once finds it.
		ClearOpen._pending.set(promptId, pending);

		let edit: PromptEditor;

		try {
			edit = await data.send(withButtons(response.body, kind, promptId));
		} catch (error) {
			ClearOpen._pending.delete(promptId);
			throw error;
		}

		setTimeout(() => {
			if (!ClearOpen._pending.delete(promptId)) return;

			const expired = config.render(`clear_${kind}.expired`, variables(pending));

			if (expired.status !== "ready") return;

			// The prompt may have been deleted, which leaves nothing to update.
			void edit(withControlRows(expired.body, [])).catch(() => null);
		}, PROMPT_LIFETIME_MS).unref();

		return null;
	}

	/**
	 * Answers a press of the confirmation's Confirm or Cancel button.
	 *
	 * @param data The command that asked, what it clears, the button, the member who pressed it,
	 * their guild's configuration, and how to acknowledge the press.
	 * @returns What the confirmation shows now, or the refusal shown only to the member who pressed.
	 */
	public static async answer(data: {
		promptId: string;
		kind: ClearKind;
		action: "confirm" | "cancel";
		member: Member;
		config: GuildConfig;
		acknowledge: () => Promise<unknown>;
	}): Promise<ResponseRenderResult> {
		const { promptId, kind, action, member, config } = data;
		const pending = ClearOpen._pending.get(promptId);

		if (!pending) {
			// After a restart, nothing remembers the prompt but its buttons.
			await data.acknowledge();

			return withoutButtons(
				config.render(`clear_${kind}.expired`, {
					...createExecutorMemberVariables(member),
					clear_count: 0
				})
			);
		}

		if (member.id !== pending.executor.id)
			return config.render(
				`clear_${kind}.not_allowed`,
				createExecutorMemberVariables(member)
			);

		// Claimed before anything else, so two presses can't both clear.
		ClearOpen._pending.delete(promptId);
		await data.acknowledge();

		if (action === "cancel")
			return withoutButtons(config.render(`clear_${kind}.cancelled`, variables(pending)));

		const count = await clear(kind, member, config);

		return withoutButtons(
			config.render(`clear_${kind}.done`, variables({ ...pending, count }))
		);
	}
}

/**
 * Lists what's open of a kind.
 *
 * @param kind What to list.
 * @param guildId The guild.
 * @returns Their IDs, oldest first.
 */
async function openIds(kind: ClearKind, guildId: string): Promise<number[]> {
	const rows =
		kind === "reports"
			? await database
					.selectFrom("MessageReport")
					.select("id")
					.where("guild_id", "=", guildId)
					.where("status", "=", MessageReportStatus.Pending)
					.orderBy("id")
					.execute()
			: await database
					.selectFrom("BanRequest")
					.select("id")
					.where("guild_id", "=", guildId)
					.where("status", "=", BanRequestStatus.Pending)
					.orderBy("id")
					.execute();

	return rows.map(row => row.id);
}

/**
 * Disregards everything open of a kind, one at a time, as a reviewer pressing Disregard would.
 *
 * @param kind What to clear.
 * @param executor The member who confirmed.
 * @param config The guild's configuration.
 * @returns How many were disregarded. Ones closed meanwhile, or that Discord refused, aren't.
 */
async function clear(kind: ClearKind, executor: Member, config: GuildConfig): Promise<number> {
	// Read again now, so the clear covers what's open at this moment.
	const ids = await openIds(kind, executor.guildId);

	if (!ids.length) return 0;

	for (const id of ids) {
		if (kind === "reports")
			await MessageReportManager.reviewReport({
				reportId: id,
				action: MessageReportReviewAction.Disregard,
				reviewer: executor,
				config,
				skipReviewerCheck: true
			});
		else
			await BanRequestManager.reviewRequest({
				requestId: id,
				action: BanRequestReviewAction.Disregard,
				reviewer: executor,
				config,
				reason: null,
				skipReviewerCheck: true
			});
	}

	const closed =
		kind === "reports"
			? await database
					.selectFrom("MessageReport")
					.select(eb => eb.fn.countAll<string>().as("count"))
					.where("guild_id", "=", executor.guildId)
					.where("id", "in", ids)
					.where("status", "=", MessageReportStatus.Disregarded)
					.where("resolved_by", "=", executor.id)
					.executeTakeFirstOrThrow()
			: await database
					.selectFrom("BanRequest")
					.select(eb => eb.fn.countAll<string>().as("count"))
					.where("guild_id", "=", executor.guildId)
					.where("id", "in", ids)
					.where("status", "=", BanRequestStatus.Disregarded)
					.where("resolved_by", "=", executor.id)
					.executeTakeFirstOrThrow();

	return Number(closed.count);
}

/**
 * The variables of a clear's responses.
 */
function variables(pending: PendingClear) {
	return { ...createExecutorMemberVariables(pending.executor), clear_count: pending.count };
}

/**
 * Adds the Confirm and Cancel buttons to a confirmation.
 */
function withButtons(body: ResponseBody, kind: ClearKind, promptId: string): ResponseBody {
	return withControlRows(body, [
		{
			type: ComponentType.ActionRow,
			components: [
				{
					type: ComponentType.Button,
					style: ButtonStyle.Danger,
					label: "Confirm",
					custom_id: `clear-open:${kind}:confirm:${promptId}`
				},
				{
					type: ComponentType.Button,
					style: ButtonStyle.Secondary,
					label: "Cancel",
					custom_id: `clear-open:${kind}:cancel:${promptId}`
				}
			]
		}
	]);
}

/**
 * Removes a response's buttons, so an answered or expired confirmation can't be pressed again.
 */
function withoutButtons(response: ResponseRenderResult): ResponseRenderResult {
	if (response.status !== "ready") return response;

	return { ...response, body: withControlRows(response.body, []) };
}
