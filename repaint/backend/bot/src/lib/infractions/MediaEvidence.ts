import {
	APIMessageTopLevelComponent,
	ComponentType,
	CreateWebhookMessageOptions,
	EditWebhookMessageOptions,
	MessageFlags,
	Snowflake
} from "@discordjs/core";
import { DiscordAPIError, RawFile } from "@discordjs/rest";
import {
	EvidenceKind,
	EvidenceMessage,
	Infraction,
	InfractionEvidence,
	nextId
} from "@repaint/database";
import { Message } from "@repaint/discord-core";
import {
	createExecutorMemberVariables,
	createInfractionVariables,
	createTargetMemberVariables
} from "@repaint/responses";
import { sql } from "kysely";
import { client, database, log } from "@root/Runtime.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import {
	DiscordWebhookCredentials,
	captureError,
	isDiscordNotFoundError,
	parseDiscordWebhookURL
} from "@lib/Utils.js";
import { resolveInfractionUsers } from "@lib/infractions/Infractions.js";

/** The most files Discord allows on one message. */
const MESSAGE_FILES = 10;

/** How many messages one sweep cleans up. */
const SWEEP_SIZE = 100;

/** The wait after a message's files couldn't be deleted, doubled each time, in milliseconds. */
const RETRY_MS = 600_000;

/** The longest such wait, in milliseconds. */
const MAX_RETRY_MS = 86_400_000;

/** How many failures in a row are reported in the server's error log. */
const REPORTED_FAILURES = 3;

/** Discord's error codes for a file that's too big. */
const TOO_BIG_CODES: ReadonlySet<number | string> = new Set([40_005, 50_045]);

/** Discord's error code for a webhook that doesn't exist. */
const UNKNOWN_WEBHOOK_CODE = 10_015;

/** The file types Discord shows in a gallery. It shows any other file by name. */
const GALLERY_TYPES = /^(image\/(png|jpe?g|gif|webp|avif)|video\/(mp4|webm|quicktime))\b/i;

/**
 * Why a file wasn't saved.
 */
type FileProblem = "too_big" | "unavailable" | "not_posted";

/**
 * A file that wasn't saved.
 */
export interface FailedFile {
	readonly name: string;
	readonly problem: FileProblem;
}

/**
 * A file held in memory until it's posted.
 */
export interface DownloadedFile {
	readonly name: string;
	readonly contentType: string | null;
	readonly data: Buffer;
}

/**
 * What saving a command's files did.
 */
export interface MediaResult {
	/** The evidence stored: one piece for each message the files went to. */
	readonly stored: readonly InfractionEvidence[];

	/** The files that weren't saved. */
	readonly failed: readonly FailedFile[];
}

/**
 * A file as the message showing it needs it.
 */
interface ShownFile {
	readonly name: string;
	readonly contentType: string | null;
}

/**
 * Names files so that each is different on its message, which is how the message refers to them.
 *
 * @param files The files.
 * @param taken The names already on the message.
 * @param isSpoiler Whether Discord should hide them until clicked.
 * @returns The files to upload.
 */
function nameFiles(
	files: readonly DownloadedFile[],
	taken: readonly string[],
	isSpoiler: boolean
): RawFile[] {
	const names = new Set(taken);

	return files.map(file => {
		// What Discord would turn the name into, since the message has to use the same one.
		const clean = file.name.replace(/^(SPOILER_)+/, "").replace(/[^\w.-]/g, "_");
		const base = `${isSpoiler ? "SPOILER_" : ""}${clean.slice(-100)}`;
		const dot = base.lastIndexOf(".") > 0 ? base.lastIndexOf(".") : base.length;
		let name = base;

		for (let copy = 2; names.has(name); copy += 1)
			name = `${base.slice(0, dot)}-${copy}${base.slice(dot)}`;

		names.add(name);
		return {
			name,
			data: file.data,
			...(file.contentType ? { contentType: file.contentType } : {})
		};
	});
}

/**
 * Shows files in a message. Discord lists them by itself under an ordinary message, but hides any
 * that a message of components doesn't name.
 *
 * @param body The message.
 * @param files Every file it holds.
 * @param isSpoiler Whether they're hidden until clicked.
 * @param usesComponents Whether the sent message already uses components, which can't be undone.
 * @returns The message, naming its files where it has to.
 */
function showFiles(
	body: CreateWebhookMessageOptions,
	files: readonly ShownFile[],
	isSpoiler: boolean,
	usesComponents: boolean
): CreateWebhookMessageOptions {
	const { content, embeds: _embeds, ...rest } = body;
	const flags = Number(body.flags ?? 0);
	if (!usesComponents && (flags & MessageFlags.IsComponentsV2) === 0) return body;

	const gallery = files.filter(file => GALLERY_TYPES.test(file.contentType ?? ""));
	const components: APIMessageTopLevelComponent[] = [
		...((body.components ?? []) as APIMessageTopLevelComponent[])
	];

	if (content) components.unshift({ type: ComponentType.TextDisplay, content });
	if (gallery.length)
		components.push({
			type: ComponentType.MediaGallery,
			items: gallery.map(file => ({
				media: { url: `attachment://${file.name}` },
				spoiler: isSpoiler
			}))
		});

	for (const file of files)
		if (!gallery.includes(file))
			components.push({
				type: ComponentType.File,
				file: { url: `attachment://${file.name}` },
				spoiler: isSpoiler
			});

	return { ...rest, flags: flags | MessageFlags.IsComponentsV2, components };
}

/**
 * Keeps infractions' files in the server's evidence channel: posts them, adds to the message
 * already there, and deletes the ones no evidence lists anymore.
 */
export class MediaEvidence {
	/**
	 * Work on each infraction's messages, so two changes to one message never overwrite each
	 * other. shortcut: one worker handles a server, so workers don't share this; lock in the
	 * database if that changes.
	 */
	private static readonly _locks = new Map<string, Promise<void>>();

	/**
	 * Checks whether a server saves files as evidence.
	 *
	 * @param config The server's configuration.
	 * @returns Whether it's on, has a channel, and someone accepted the warning.
	 */
	public static isEnabled(config: GuildConfig): boolean {
		const settings = config.data.infractions.media_evidence;

		return settings.enabled && settings.webhook !== null && settings.acceptance !== null;
	}

	/**
	 * Posts files for an infraction, on its latest message while there's room and on new ones
	 * after that, and stores them as evidence.
	 *
	 * @param data The infraction, the files, who gave them, and the server's configuration.
	 * @returns What was stored, and the files that couldn't be posted.
	 */
	public static post(data: {
		readonly infraction: Infraction;
		readonly files: readonly DownloadedFile[];
		readonly authorId: Snowflake;
		readonly config: GuildConfig;
	}): Promise<MediaResult> {
		const { infraction, config } = data;

		return MediaEvidence._locked(infraction.guild_id, infraction.id, async () => {
			const webhook = config.data.infractions.media_evidence.webhook;
			const credentials = parseDiscordWebhookURL(webhook?.url);
			const stored: InfractionEvidence[] = [];
			let files = data.files;

			try {
				if (!credentials) throw new Error("The evidence channel has no webhook.");

				let open = await MediaEvidence._findOpen(infraction, credentials);

				while (files.length) {
					const kept = new Set(open?.attachments.map(file => file.id));
					const batch = files.slice(0, MESSAGE_FILES - kept.size);
					const sent = await MediaEvidence._send({
						infraction,
						batch,
						open,
						credentials,
						config
					}).catch((error: unknown) => {
						if (!open) throw error;

						// A new message can still work where changing the old one didn't.
						log.debug(
							{ err: error, guildId: config.id, infractionId: infraction.id },
							"Could not add files to an evidence message."
						);
						return null;
					});

					open = null;
					if (!sent) continue;

					stored.push(
						await MediaEvidence._remember({
							infraction,
							message: sent,
							added: sent.attachments
								.map(file => file.id)
								.filter(id => !kept.has(id)),
							webhookId: credentials.id,
							authorId: data.authorId
						})
					);
					files = files.slice(batch.length);
				}

				return { stored, failed: [] };
			} catch (error) {
				captureError(error, "Post files in the evidence channel.", {
					guildId: config.id,
					channelId: webhook?.channel_id
				});
				const problem =
					error instanceof DiscordAPIError && TOO_BIG_CODES.has(error.code)
						? "too_big"
						: "not_posted";

				return { stored, failed: files.map(file => ({ name: file.name, problem })) };
			}
		});
	}

	/**
	 * Deletes the files of evidence or infractions that were just deleted. Failures are tried
	 * again by {@link MediaEvidence.sweep}.
	 *
	 * @param guildId The server.
	 * @param infractionIds The infractions, which may be gone.
	 */
	public static async settle(
		guildId: Snowflake,
		infractionIds: readonly number[]
	): Promise<void> {
		if (!infractionIds.length) return;

		try {
			const messages = await database
				.selectFrom("EvidenceMessage")
				.selectAll()
				.where("guild_id", "=", guildId)
				.where("infraction_id", "in", [...infractionIds])
				.execute();

			for (const message of messages) await MediaEvidence._settleMessage(message);
		} catch (error) {
			captureError(error, "Delete evidence files.", { guildId });
		}
	}

	/**
	 * Deletes files no evidence lists anymore, wherever the evidence was deleted from: tries that
	 * failed, undone AI actions, and erasure requests.
	 */
	public static async sweep(): Promise<void> {
		const guildIds = [...client.state.guilds.keys()];
		if (!guildIds.length) return;

		// shortcut: compares every message this worker's servers have, mark them when their
		// evidence is deleted once that's slow.
		const messages = await database
			.selectFrom("EvidenceMessage as message")
			.selectAll("message")
			.where("message.guild_id", "in", guildIds)
			.where("message.retry_at", "<=", new Date())
			.where(
				sql<boolean>`cardinality(message.attachment_ids) <> (
					SELECT COALESCE(SUM(cardinality(evidence.attachment_ids)), 0)
					FROM "InfractionEvidence" AS evidence
					WHERE evidence.guild_id = message.guild_id
						AND evidence.message_id = message.message_id
				)`
			)
			.orderBy("message.retry_at")
			.limit(SWEEP_SIZE)
			.execute();

		for (const message of messages) await MediaEvidence._settleMessage(message);
	}

	/**
	 * Finds an infraction's latest message, when the current webhook can still add files to it.
	 *
	 * @param infraction The infraction.
	 * @param credentials The server's evidence webhook.
	 * @returns The message as Discord has it, or null when a new one is needed.
	 */
	private static async _findOpen(
		infraction: Infraction,
		credentials: DiscordWebhookCredentials
	): Promise<Message | null> {
		const latest = await database
			.selectFrom("EvidenceMessage")
			.selectAll()
			.where("guild_id", "=", infraction.guild_id)
			.where("infraction_id", "=", infraction.id)
			.orderBy("created_at", "desc")
			.limit(1)
			.executeTakeFirst();
		if (latest?.webhook_id !== credentials.id) return null;

		const message = await client
			.fetchWebhookMessage(credentials.id, credentials.token, latest.message_id)
			.catch((error: unknown) => {
				if (isDiscordNotFoundError(error)) return null;
				throw error;
			});

		return message && message.attachments.length < MESSAGE_FILES ? message : null;
	}

	/**
	 * Posts files on a new message, or adds them to one.
	 *
	 * @param data The infraction, the files, the message to add to, the webhook, and the config.
	 * @returns The message as Discord has it now.
	 */
	private static async _send(data: {
		readonly infraction: Infraction;
		readonly batch: readonly DownloadedFile[];
		readonly open: Message | null;
		readonly credentials: DiscordWebhookCredentials;
		readonly config: GuildConfig;
	}): Promise<Message> {
		const { batch, open, credentials, config } = data;
		const kept = open?.attachments ?? [];
		const files = nameFiles(
			batch,
			kept.map(file => file.filename),
			config.data.infractions.media_evidence.spoiler
		);
		const body = await MediaEvidence._render(
			data.infraction,
			[
				...kept.map(file => ({ name: file.filename, contentType: file.contentType })),
				...files.map((file, index) => ({
					name: file.name,
					contentType: batch[index]!.contentType
				}))
			],
			open,
			config
		);

		if (!open)
			return client.executeWebhook(credentials.id, credentials.token, {
				...body,
				files,
				wait: true
			});

		return MediaEvidence._edit(open, credentials, body, {
			files,
			// Discord drops every file an edit doesn't name.
			attachments: [
				...kept.map(file => ({ id: file.id })),
				...files.map((file, index) => ({ id: String(index), filename: file.name }))
			]
		});
	}

	/**
	 * Edits an evidence message, replacing everything it says.
	 *
	 * @param message The message as Discord has it.
	 * @param credentials The webhook that sent it.
	 * @param body What it says now.
	 * @param files Its files.
	 * @returns The message as Discord has it now.
	 */
	private static _edit(
		message: Message,
		credentials: DiscordWebhookCredentials,
		body: CreateWebhookMessageOptions,
		files: Pick<EditWebhookMessageOptions, "attachments" | "files">
	): Promise<Message> {
		const { content, embeds, components, flags, allowed_mentions } = body;
		const usesComponents = message.flags.has(MessageFlags.IsComponentsV2);

		return client.editWebhookMessage(credentials.id, credentials.token, message.id, {
			components: components ?? [],
			...(flags === undefined ? {} : { flags }),
			...(allowed_mentions ? { allowed_mentions } : {}),
			// An ordinary message keeps what an edit leaves out; one of components takes neither.
			...(usesComponents ? {} : { content: content ?? null, embeds: embeds ?? [] }),
			...files
		});
	}

	/**
	 * Renders an evidence message with the server's text.
	 *
	 * @param infraction The infraction.
	 * @param files Every file the message holds.
	 * @param sent The message being changed, or null for a new one.
	 * @param config The server's configuration.
	 * @returns The message, with only its files when the server turned its text off.
	 */
	private static async _render(
		infraction: Infraction,
		files: readonly ShownFile[],
		sent: Message | null,
		config: GuildConfig
	): Promise<CreateWebhookMessageOptions> {
		const users = await resolveInfractionUsers(infraction);
		const response = config.render("evidence.stored", {
			...createExecutorMemberVariables(users.executor),
			...createTargetMemberVariables(users.target),
			...createInfractionVariables(infraction),
			file_count: files.length
		});

		return showFiles(
			response.status === "ready" ? response.body : { allowed_mentions: { parse: [] } },
			files,
			config.data.infractions.media_evidence.spoiler,
			sent?.flags.has(MessageFlags.IsComponentsV2) ?? false
		);
	}

	/**
	 * Stores a message's new files as one piece of evidence.
	 *
	 * @param data The infraction, the message, its new files, the webhook, and who gave them.
	 * @returns The evidence.
	 * @throws When it can't be stored, such as when the infraction was deleted meanwhile. A sweep
	 * then deletes the files.
	 */
	private static async _remember(data: {
		readonly infraction: Infraction;
		readonly message: Message;
		readonly added: readonly Snowflake[];
		readonly webhookId: Snowflake;
		readonly authorId: Snowflake;
	}): Promise<InfractionEvidence> {
		const { infraction, message, added } = data;

		// Stored first and on its own, so posted files are never without a record.
		await database
			.insertInto("EvidenceMessage")
			.values({
				guild_id: infraction.guild_id,
				message_id: message.id,
				channel_id: message.channelId,
				webhook_id: data.webhookId,
				infraction_id: infraction.id,
				attachment_ids: [...added]
			})
			.onConflict(conflict =>
				conflict.columns(["guild_id", "message_id"]).doUpdateSet({
					attachment_ids: sql`"EvidenceMessage".attachment_ids || excluded.attachment_ids`
				})
			)
			.execute();

		return database.transaction().execute(async transaction =>
			transaction
				.insertInto("InfractionEvidence")
				.values({
					id: await nextId(transaction, infraction.guild_id, "InfractionEvidence"),
					guild_id: infraction.guild_id,
					infraction_id: infraction.id,
					author_id: data.authorId,
					kind: EvidenceKind.Media,
					content: `https://discord.com/channels/${infraction.guild_id}/${message.channelId}/${message.id}`,
					message_id: message.id,
					attachment_ids: [...added]
				})
				.returningAll()
				.executeTakeFirstOrThrow()
		);
	}

	/**
	 * Makes a message hold only the files its evidence still lists, deleting it once there are
	 * none. A failure is left for a later sweep.
	 *
	 * @param message The message.
	 */
	private static _settleMessage(message: EvidenceMessage): Promise<void> {
		return MediaEvidence._locked(message.guild_id, message.infraction_id, async () => {
			// Read again, since it may have changed while this waited its turn.
			const row = await database
				.selectFrom("EvidenceMessage")
				.selectAll()
				.where("guild_id", "=", message.guild_id)
				.where("message_id", "=", message.message_id)
				.executeTakeFirst();
			if (!row) return;

			const evidence = await database
				.selectFrom("InfractionEvidence")
				.select("attachment_ids")
				.where("guild_id", "=", row.guild_id)
				.where("message_id", "=", row.message_id)
				.execute();
			const listed = new Set(evidence.flatMap(item => item.attachment_ids));
			const kept = row.attachment_ids.filter(id => listed.has(id));
			if (kept.length && kept.length === row.attachment_ids.length) return;

			try {
				const config = await ConfigManager.getGuildConfig(row.guild_id);

				if (row.erase || config.data.infractions.media_evidence.delete_stored_files) {
					if (!kept.length) await MediaEvidence._deleteMessage(row, config);
					else if (!(await MediaEvidence._dropFiles(row, kept, config)))
						// Only the webhook that sent it can. It goes with its last evidence.
						return await MediaEvidence._postpone(row, row.attempts, MAX_RETRY_MS);
				}

				await MediaEvidence._forget(row, kept);
			} catch (error) {
				const attempts = row.attempts + 1;

				if (attempts === REPORTED_FAILURES)
					captureError(error, "Delete files from the evidence channel.", {
						guildId: row.guild_id,
						channelId: row.channel_id
					});
				else
					log.debug(
						{ err: error, guildId: row.guild_id },
						"Could not delete evidence files."
					);

				await MediaEvidence._postpone(
					row,
					attempts,
					Math.min(RETRY_MS * 2 ** row.attempts, MAX_RETRY_MS)
				);
			}
		});
	}

	/**
	 * Deletes an evidence message. One that's already gone counts as deleted.
	 *
	 * @param row The message.
	 * @param config The server's configuration.
	 */
	private static async _deleteMessage(row: EvidenceMessage, config: GuildConfig): Promise<void> {
		const credentials = MediaEvidence._senderOf(row, config);

		if (credentials)
			try {
				await client.deleteWebhookMessage(
					credentials.id,
					credentials.token,
					row.message_id
				);
				return;
			} catch (error) {
				if (!isDiscordNotFoundError(error)) throw error;
				// The webhook being gone says nothing about its message.
				if (!isUnknownWebhook(error)) return;
			}

		await client
			.deleteChannelMessage(row.channel_id, row.message_id)
			.catch((error: unknown) => {
				if (!isDiscordNotFoundError(error)) throw error;
			});
	}

	/**
	 * Takes deleted evidence's files off a message that still holds others.
	 *
	 * @param row The message.
	 * @param kept The files its evidence still lists.
	 * @param config The server's configuration.
	 * @returns Whether that's done, which takes the webhook that sent it.
	 */
	private static async _dropFiles(
		row: EvidenceMessage,
		kept: readonly Snowflake[],
		config: GuildConfig
	): Promise<boolean> {
		const credentials = MediaEvidence._senderOf(row, config);
		if (!credentials) return false;

		const infraction = await database
			.selectFrom("Infraction")
			.selectAll()
			.where("guild_id", "=", row.guild_id)
			.where("id", "=", row.infraction_id)
			.executeTakeFirstOrThrow();

		try {
			const message = await client.fetchWebhookMessage(
				credentials.id,
				credentials.token,
				row.message_id
			);
			// Files the server chose to keep earlier stay, though Repaint no longer lists them.
			const dropped = new Set(row.attachment_ids.filter(id => !kept.includes(id)));
			const files = message.attachments.filter(file => !dropped.has(file.id));
			const body = await MediaEvidence._render(
				infraction,
				files.map(file => ({ name: file.filename, contentType: file.contentType })),
				message,
				config
			);

			await MediaEvidence._edit(message, credentials, body, {
				attachments: files.map(file => ({ id: file.id }))
			});
		} catch (error) {
			if (!isDiscordNotFoundError(error)) throw error;
			return !isUnknownWebhook(error);
		}

		return true;
	}

	/**
	 * Gets the server's evidence webhook when it's the one that sent a message.
	 *
	 * @param row The message.
	 * @param config The server's configuration.
	 * @returns The webhook, or null when another one sent it.
	 */
	private static _senderOf(
		row: EvidenceMessage,
		config: GuildConfig
	): DiscordWebhookCredentials | null {
		const credentials = parseDiscordWebhookURL(
			config.data.infractions.media_evidence.webhook?.url
		);

		return credentials?.id === row.webhook_id ? credentials : null;
	}

	/**
	 * Stops keeping track of files that were dealt with, and of the message once none are left.
	 *
	 * @param row The message.
	 * @param kept The files its evidence still lists.
	 */
	private static async _forget(row: EvidenceMessage, kept: readonly Snowflake[]): Promise<void> {
		if (kept.length)
			await database
				.updateTable("EvidenceMessage")
				.set({ attachment_ids: [...kept], erase: false, attempts: 0 })
				.where("guild_id", "=", row.guild_id)
				.where("message_id", "=", row.message_id)
				.execute();
		else
			await database
				.deleteFrom("EvidenceMessage")
				.where("guild_id", "=", row.guild_id)
				.where("message_id", "=", row.message_id)
				.execute();
	}

	/**
	 * Leaves a message for a later sweep.
	 *
	 * @param row The message.
	 * @param attempts How many times in a row it failed.
	 * @param delay How long to wait, in milliseconds.
	 */
	private static async _postpone(
		row: EvidenceMessage,
		attempts: number,
		delay: number
	): Promise<void> {
		await database
			.updateTable("EvidenceMessage")
			.set({ attempts, retry_at: new Date(Date.now() + delay) })
			.where("guild_id", "=", row.guild_id)
			.where("message_id", "=", row.message_id)
			.execute();
	}

	/**
	 * Runs work on an infraction's messages after any already running.
	 *
	 * @param guildId The server.
	 * @param infractionId The infraction.
	 * @param work The work.
	 * @returns What it returned.
	 */
	private static _locked<Result>(
		guildId: Snowflake,
		infractionId: number,
		work: () => Promise<Result>
	): Promise<Result> {
		const key = `${guildId}:${infractionId}`;
		const result = (MediaEvidence._locks.get(key) ?? Promise.resolve()).then(work);
		const settled = result
			.then(
				() => undefined,
				() => undefined
			)
			.finally(() => {
				if (MediaEvidence._locks.get(key) === settled) MediaEvidence._locks.delete(key);
			});

		MediaEvidence._locks.set(key, settled);
		return result;
	}
}

/**
 * Checks whether Discord refused a request because its webhook doesn't exist.
 *
 * @param error The thrown error.
 * @returns Whether it did.
 */
function isUnknownWebhook(error: unknown): boolean {
	return error instanceof DiscordAPIError && error.code === UNKNOWN_WEBHOOK_CODE;
}
