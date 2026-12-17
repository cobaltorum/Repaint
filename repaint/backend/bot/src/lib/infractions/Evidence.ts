import { ApplicationCommandOptionType, Snowflake } from "@discordjs/core";
import { Infraction, InfractionAction, InfractionEvidence, nextIds } from "@repaint/database";
import { Member, Message } from "@repaint/discord-core";
import { canManageEvidence } from "@repaint/config";
import {
	ResponseRenderResult,
	createExecutorMemberVariables,
	createInfractionVariables,
	createEvidenceListVariables,
	createTargetMemberVariables
} from "@repaint/responses";
import { client, database, log } from "@root/Runtime.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { sendLog } from "@lib/Logging.js";
import { parseDiscordWebhookURL } from "@lib/Utils.js";
import { resolveInfractionUsers } from "@lib/infractions/Infractions.js";
import { MediaEvidence } from "@lib/infractions/MediaEvidence.js";
import { EvidenceFiles, MediaUpload, selectFiles } from "@lib/infractions/MediaUpload.js";
import {
	EVIDENCE_LIMITS,
	EvidenceItem,
	checkEvidence,
	parseEvidence
} from "@lib/infractions/EvidenceInput.js";

/**
 * The log each kind of infraction is announced with. Adding or deleting evidence re-renders it.
 */
export const INFRACTION_LOG_KEYS = {
	[InfractionAction.Warn]: "logging.warn_done",
	[InfractionAction.Mute]: "logging.mute_done",
	[InfractionAction.Unmute]: "logging.unmute_done",
	[InfractionAction.Kick]: "logging.kick_done",
	[InfractionAction.Ban]: "logging.ban_done",
	[InfractionAction.Unban]: "logging.unban_done"
} as const satisfies Record<InfractionAction, string>;

const INFRACTION_LOGS: ReadonlySet<string> = new Set(Object.values(INFRACTION_LOG_KEYS));

/**
 * A change to an infraction's evidence, as its logs describe it.
 */
type EvidenceChange =
	| { readonly kind: "added"; readonly items: readonly InfractionEvidence[] }
	| { readonly kind: "deleted"; readonly items: readonly InfractionEvidence[] };

/**
 * The message flag punishment commands take evidence with: `-e <link> -e <link>`. It takes every
 * word up to the next flag, so the reason has to come before it.
 */
export const EVIDENCE_FLAG = {
	keys: ["evidence", "e"],
	parseValue: true,
	acceptsValue: () => true
};

/**
 * The slash command option punishment commands take evidence with.
 */
export const EVIDENCE_OPTION = {
	name: "evidence",
	type: ApplicationCommandOptionType.String,
	description: "Links or text backing the infraction. Separate links with spaces.",
	required: false,
	max_length: 6_000
} as const;

/**
 * Evidence read from a command, with its files when there are any to save, or the response
 * refusing it.
 */
export type CommandEvidence =
	| {
			readonly items: readonly EvidenceItem[];
			readonly media?: MediaUpload;
			readonly refusal?: never;
	  }
	| { readonly refusal: ResponseRenderResult; readonly items?: never; readonly media?: never };

/**
 * Links to an infraction's log message in each channel it was sent to, the first one first.
 *
 * @param infraction The infraction.
 * @returns The links, none when it wasn't logged.
 */
export function logLinks(
	infraction: Pick<Infraction, "log_message_url" | "log_copy_urls">
): { url: string; channel_id: string }[] {
	return [infraction.log_message_url, ...infraction.log_copy_urls]
		.filter(url => url !== null)
		.map(url => ({ url, channel_id: url.split("/").at(-2)! }));
}

export class EvidenceManager {
	/**
	 * Reads the evidence given to a command and checks it against the limits.
	 *
	 * @param data The words given, where a slash option's text is split on spaces, the command's
	 * files, who ran it, and the config.
	 * @returns The evidence, or the response refusing it.
	 */
	public static read(data: {
		readonly words: readonly string[];
		readonly files: EvidenceFiles;
		readonly executor: Member;
		readonly config: GuildConfig;
	}): CommandEvidence {
		const { config } = data;
		const variables = createExecutorMemberVariables(data.executor);
		const items = parseEvidence(data.words);

		const files = selectFiles(data.files, items.length > 0, config);

		if (files === "conflict")
			return { refusal: config.render("evidence.files_conflict", variables) };
		if (files === "disabled")
			return { refusal: config.render("evidence.attachments_refused", variables) };

		switch (checkEvidence(items)) {
			case "too_many":
				return {
					refusal: config.render("evidence.too_many", {
						...variables,
						evidence_limit: EVIDENCE_LIMITS.items
					})
				};
			case "item_too_long":
				return {
					refusal: config.render("evidence.item_too_long", {
						...variables,
						evidence_link_limit: EVIDENCE_LIMITS.link,
						evidence_text_limit: EVIDENCE_LIMITS.text
					})
				};
			case null:
				return files.length
					? { items, media: new MediaUpload(files, data.executor, config) }
					: { items };
		}
	}

	/**
	 * Splits a slash command option's text into words for {@link EvidenceManager.read}.
	 *
	 * @param text The option's text, or null when it wasn't given.
	 * @returns The words.
	 */
	public static words(text: string | null): string[] {
		return text?.split(/\s+/) ?? [];
	}

	/**
	 * Gets an infraction's evidence, oldest first.
	 *
	 * @param infraction The infraction.
	 * @returns Its evidence.
	 */
	public static list(
		infraction: Pick<Infraction, "guild_id" | "id">
	): Promise<InfractionEvidence[]> {
		return database
			.selectFrom("InfractionEvidence")
			.selectAll()
			.where("guild_id", "=", infraction.guild_id)
			.where("infraction_id", "=", infraction.id)
			.orderBy("created_at", "asc")
			.orderBy("id", "asc")
			.execute();
	}

	/**
	 * Stores evidence without touching any log, for evidence given with the punishment itself,
	 * which its log already shows.
	 *
	 * @param data The infraction, who added the evidence, and the evidence.
	 * @returns The stored evidence, in the order given.
	 */
	public static async store(data: {
		readonly infraction: Pick<Infraction, "id" | "guild_id">;
		readonly authorId: Snowflake;
		readonly items: readonly EvidenceItem[];
	}): Promise<InfractionEvidence[]> {
		if (!data.items.length) return [];

		const now = Date.now();
		// IDs count up in the given order, which ordering falls back to.
		const ids = await nextIds(
			database,
			data.infraction.guild_id,
			"InfractionEvidence",
			data.items.length
		);
		const rows = data.items.map((item, index) => ({
			id: ids[index]!,
			guild_id: data.infraction.guild_id,
			infraction_id: data.infraction.id,
			author_id: data.authorId,
			kind: item.kind,
			content: item.content,
			created_at: new Date(now)
		}));

		return database.insertInto("InfractionEvidence").values(rows).returningAll().execute();
	}

	/**
	 * Adds evidence to an infraction, then shows it in the infraction's log or an evidence log.
	 *
	 * @param data The infraction, the member adding the evidence, the evidence, the files already
	 * stored as evidence, and the config.
	 * @returns The stored evidence.
	 */
	public static async add(data: {
		readonly infraction: Infraction;
		readonly executor: Member;
		readonly items: readonly EvidenceItem[];
		readonly media?: readonly InfractionEvidence[];
		readonly config: GuildConfig;
	}): Promise<InfractionEvidence[]> {
		// The files were stored first, so they come first in the infraction's list too.
		const added = [
			...(data.media ?? []),
			...(await EvidenceManager.store({
				infraction: data.infraction,
				authorId: data.executor.id,
				items: data.items
			}))
		];
		if (!added.length) return added;

		void EvidenceManager._announce(data.infraction, data.executor, data.config, {
			kind: "added",
			items: added
		});

		return added;
	}

	/**
	 * Deletes evidence, then updates each affected infraction's log and sends evidence logs.
	 *
	 * @remarks Check {@link EvidenceManager.canManage} first.
	 * @param data The guild's evidence IDs, the member deleting them or null when their
	 * message was deleted, and the config.
	 * @returns The deleted evidence. IDs from other guilds or that don't exist are skipped.
	 */
	public static async delete(data: {
		readonly ids: readonly number[];
		readonly executor: Member | null;
		readonly config: GuildConfig;
	}): Promise<InfractionEvidence[]> {
		if (!data.ids.length) return [];

		const deleted = await database
			.deleteFrom("InfractionEvidence")
			.where("guild_id", "=", data.config.id)
			.where("id", "in", [...data.ids])
			.returningAll()
			.execute();

		const byInfraction = Map.groupBy(deleted, item => item.infraction_id);

		void MediaEvidence.settle(data.config.id, [...byInfraction.keys()]);

		for (const [infractionId, items] of byInfraction) {
			const infraction = await database
				.selectFrom("Infraction")
				.selectAll()
				.where("guild_id", "=", data.config.id)
				.where("id", "=", infractionId)
				.executeTakeFirst();

			if (infraction)
				void EvidenceManager._announce(infraction, data.executor, data.config, {
					kind: "deleted",
					items
				});
		}

		return deleted;
	}

	/**
	 * Deletes the evidence whose files were on deleted messages, when the server wants that.
	 *
	 * @param guildId The server.
	 * @param messageIds The deleted messages.
	 */
	public static async messagesDeleted(
		guildId: Snowflake,
		messageIds: readonly Snowflake[]
	): Promise<void> {
		const config = await ConfigManager.getGuildConfig(guildId);
		if (!messageIds.length || !config.data.infractions.media_evidence.delete_with_message)
			return;

		// Repaint's own deletions find nothing here, since it deletes the evidence first.
		const evidence = await database
			.selectFrom("InfractionEvidence")
			.select("id")
			.where("guild_id", "=", guildId)
			.where("message_id", "in", [...messageIds])
			.execute();

		// Discord's audit log leaves out deleted webhook messages, so nobody can be named.
		await EvidenceManager.delete({
			ids: evidence.map(item => item.id),
			executor: null,
			config
		});
	}

	/**
	 * Checks whether a member may delete evidence in their server.
	 *
	 * @param member The member.
	 * @param config The server's configuration.
	 * @returns Whether they may.
	 */
	public static canManage(member: Member, config: GuildConfig): boolean {
		return canManageEvidence({
			ownerId: client.state.guilds.get(config.id)?.ownerId,
			userId: member.id,
			roles: member.roles,
			permissions: member.permissions.bitField,
			managerRoles: config.data.infractions.evidence_manager_roles
		});
	}

	/**
	 * Remembers an infraction's log message, so evidence added later can be shown in it. Logs
	 * other than an infraction's own are ignored.
	 *
	 * @param key The log's response key.
	 * @param infractionId The infraction the log is about.
	 * @param messages The sent log, in each of its channels.
	 * @param guildId The log's guild.
	 */
	public static async rememberLog(
		key: string,
		infractionId: unknown,
		messages: readonly Message[],
		guildId: Snowflake
	): Promise<void> {
		if (!messages.length || typeof infractionId !== "number" || !INFRACTION_LOGS.has(key))
			return;

		const [url, ...copies] = messages.map(
			message =>
				`https://discord.com/channels/${guildId}/${message.channelId}/${message.id}`
		);

		await database
			.updateTable("Infraction")
			.set({ log_message_url: url, log_copy_urls: copies })
			.where("guild_id", "=", guildId)
			.where("id", "=", infractionId)
			.execute()
			.catch(error =>
				log.warn(
					{ err: error, infractionId },
					"Could not remember an infraction's log."
				)
			);
	}

	/**
	 * Shows an evidence change: edits the infraction's log to list its evidence, and sends an
	 * evidence log when that fails or the server always wants one. Failures are logged and never
	 * reach the member, whose evidence is already saved.
	 *
	 * @param infraction The infraction.
	 * @param executor The member who changed its evidence, or null when its message was deleted.
	 * @param config The server's configuration.
	 * @param change What changed.
	 */
	private static async _announce(
		infraction: Infraction,
		executor: Member | null,
		config: GuildConfig,
		change: EvidenceChange
	): Promise<void> {
		try {
			const evidence = await EvidenceManager.list(infraction);
			const users = await resolveInfractionUsers(infraction);
			const infractionVariables = {
				...createInfractionVariables(infraction),
				...createEvidenceListVariables("infraction_evidence", evidence)
			};
			const isEdited = await EvidenceManager._editLog(infraction, config, {
				...createExecutorMemberVariables(users.executor),
				...createTargetMemberVariables(users.target),
				...infractionVariables
			});

			const logging = config.data.logging;
			const hasOwnDestination = logging.evidence.webhooks.length > 0;

			if (isEdited && !(hasOwnDestination && logging.evidence.always_send)) return;

			const variables = {
				...createExecutorMemberVariables(executor ?? client.user),
				...createTargetMemberVariables(users.target),
				...infractionVariables,
				infraction_log_url: infraction.log_message_url,
				infraction_log_urls: logLinks(infraction)
			};
			const category = hasOwnDestination ? "evidence" : "infractions";

			if (change.kind === "added")
				await sendLog({
					config,
					category,
					key: "logging.evidence_added",
					variables: {
						...variables,
						// Numbered where they sit in the infraction's list.
						...createEvidenceListVariables(
							"evidence_added",
							change.items,
							evidence.length - change.items.length + 1
						)
					}
				});
			else
				await sendLog({
					config,
					category,
					key: "logging.evidence_deleted",
					variables: {
						...variables,
						...createEvidenceListVariables("evidence_deleted", change.items),
						evidence_message_deleted: executor === null
					}
				});
		} catch (error) {
			log.warn(
				{ err: error, guildId: config.id, infractionId: infraction.id },
				"Could not show an evidence change in the logs."
			);
		}
	}

	/**
	 * Re-renders an infraction's log with its evidence and edits the sent message in each channel
	 * infractions are still logged in.
	 *
	 * @param infraction The infraction.
	 * @param config The server's configuration.
	 * @param variables The log's variables, with the current evidence.
	 * @returns Whether every copy was edited. None can be when the log was never sent, or its
	 * channels aren't used anymore.
	 */
	private static async _editLog(
		infraction: Infraction,
		config: GuildConfig,
		variables: Parameters<GuildConfig["render"]>[1]
	): Promise<boolean> {
		const { webhooks } = config.data.logging.infractions;
		const copies = [infraction.log_message_url, ...infraction.log_copy_urls].flatMap(url => {
			const [channelId, messageId] = url?.split("/").slice(-2) ?? [];
			const webhook = webhooks.find(entry => entry.channel_id === channelId);

			return webhook && messageId ? [{ url: webhook.url, messageId }] : [];
		});
		if (!copies.length) return false;

		const response = config.render(
			INFRACTION_LOG_KEYS[infraction.action],
			variables as never
		);
		if (response.status !== "ready") return false;

		const edited = await Promise.all(
			copies.map(async ({ url, messageId }) => {
				const credentials = parseDiscordWebhookURL(url);
				if (!credentials) return false;

				return client
					.editWebhookMessage(
						credentials.id,
						credentials.token,
						messageId,
						response.body
					)
					.then(() => true)
					.catch(error => {
						// Expected once the log is deleted or the server swaps its webhook.
						log.debug(
							{ err: error, guildId: config.id, infractionId: infraction.id },
							"Could not edit an infraction's log."
						);
						return false;
					});
			})
		);

		return edited.every(Boolean);
	}
}
