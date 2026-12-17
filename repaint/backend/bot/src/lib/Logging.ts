import { RawFile } from "@discordjs/rest";
import {
	GuildResponseKey,
	ResponseRenderVariables,
	LogChangeVariableDefinitions,
	MessageReferenceLogVariableDefinitions,
	ResponseVariableValues
} from "@repaint/responses";
import { Message, Channel, Member, PartialMessage, Role } from "@repaint/discord-core";
import { ChannelType } from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import { client } from "@root/Runtime.js";
import {
	captureError,
	parseDiscordWebhookURL,
	isHiddenChannel,
	truncate,
	getMessageAttachmentURLs,
	getMessageText,
	getReplyReferenceId
} from "@lib/Utils.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { PurgeResult } from "@lib/MessagePurge.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { MessageManager } from "@lib/Messages.js";
import { TranscriptManager } from "@lib/Transcripts.js";

/**
 * Renders a configured log and sends it to each of its channels, with any files attached. Expected
 * Discord failures go to the Error Log, and one channel's don't stop the others.
 *
 * @returns The sent messages: none when disabled, ignored or invalid, or when every delivery fails.
 */
export async function sendLog<Key extends GuildResponseKey>(data: {
	config: GuildConfig;
	category: keyof GuildConfig["data"]["logging"];
	key: Key;
	variables: ResponseRenderVariables<Key>;
	files?: readonly RawFile[];
}): Promise<Message[]> {
	const { webhooks } = data.config.data.logging[data.category];
	if (!webhooks.length) return [];

	const targetId =
		"target_id" in data.variables && typeof data.variables.target_id === "string"
			? data.variables.target_id
			: undefined;

	if (
		data.category === "quick_mutes" ||
		data.category === "quick_purges" ||
		data.category === "infractions"
	) {
		const channelId =
			"channel_id" in data.variables && typeof data.variables.channel_id === "string"
				? data.variables.channel_id
				: undefined;

		if (
			isLogIgnored({
				config: data.config,
				category: data.category,
				userId: targetId,
				channelId
			})
		)
			return [];
	}

	const context = { targetId, guildId: data.config.id, responseKey: data.key };
	const response = data.config.render(data.key, data.variables);

	if (response.status === "invalid")
		BotErrorManager.record({
			...context,
			code: "invalid_response",
			operation: "Render a server log."
		});

	if (response.status !== "ready") return [];

	const sent = await Promise.all(
		webhooks.map(async webhook => {
			const credentials = parseDiscordWebhookURL(webhook.url);

			if (!credentials) {
				BotErrorManager.record({
					...context,
					channelId: webhook.channel_id,
					code: "invalid_webhook",
					operation: "Send a server log."
				});

				return null;
			}

			return client
				.executeWebhook(credentials.id, credentials.token, {
					...response.body,
					...(data.files?.length ? { files: [...data.files] } : {}),
					wait: true
				})
				.catch(error => {
					captureError(error, "Send a server log.", {
						...context,
						channelId: webhook.channel_id
					});

					return null;
				});
		})
	);

	return sent.filter(message => message !== null);
}

/**
 * Resolves channel ancestors and cached member roles without adding REST requests to gateway events.
 */
export function isLogIgnored(data: {
	config: GuildConfig;
	category: keyof GuildConfig["data"]["logging"];
	channelId?: string;
	channel?: Channel;
	userId?: string;
	roles?: readonly string[];
	/** Whether a bot or a webhook is who the log is about. Bulk deletes and purges leave it out. */
	bot?: boolean;
}): boolean {
	const settings = data.config.data.logging[data.category];
	if ("ignore_bots" in settings && settings.ignore_bots && data.bot) return true;
	if ("ignored_users" in settings && data.userId && settings.ignored_users.includes(data.userId))
		return true;

	if ("ignored_roles" in settings && settings.ignored_roles.length) {
		let roles = data.roles;

		if (!roles && data.userId) {
			roles = client.state.members.get(`${data.config.id}:${data.userId}`)?.roles;
		}

		if (roles?.some(id => settings.ignored_roles.includes(id))) return true;
	}

	if ("ignored_channels" in settings && data.channelId) {
		const visited = new Set<string>();
		let id: string | null = data.channelId;

		while (id && !visited.has(id)) {
			if (settings.ignored_channels.includes(id)) return true;

			visited.add(id);

			const channel: Channel | undefined =
				(id === data.channelId ? data.channel : undefined) ??
				client.state.channels.get(id);

			id = channel && "parentId" in channel ? channel.parentId : null;
		}
	}

	return false;
}

type ReferenceVariables = ResponseVariableValues<typeof MessageReferenceLogVariableDefinitions>;
type ChangeVariables = ResponseVariableValues<typeof LogChangeVariableDefinitions>;
type LogKey = Extract<
	GuildResponseKey,
	`logging.${"message" | "member" | "channel" | "role"}_${string}`
>;
type LogEvent = LogKey extends `logging.${infer Event}` ? Event : never;
type LogData = {
	[Event in LogEvent]: {
		event: Event;
		variables: Omit<ResponseRenderVariables<`logging.${Event}`>, "event">;
	};
}[LogEvent];
type Category = "messages" | "members" | "channels" | "roles";

/**
 * What a channel log calls a channel Repaint can't view, whose name is a placeholder.
 */
const HIDDEN_CHANNEL_NAME = "a channel Repaint can't see";

/**
 * What a channel log says in place of a hidden channel's settings.
 */
const HIDDEN_CHANNEL_SETTINGS = "Repaint couldn't see this channel, so its settings aren't known.";

export class Logging {
	/**
	 * Logs a deleted message using pending or persisted snapshots without fetching Discord history.
	 */
	public static async messageDelete(data: {
		guildId: string;
		channelId: string;
		messageId: string;
	}): Promise<void> {
		const config = await ConfigManager.getGuildConfig(data.guildId);
		const settings = config.data.logging.messages;
		if (!settings.webhooks.length || !settings.events.includes("Delete")) return;

		const message = await MessageManager.get(data.guildId, data.messageId);
		if (
			isLogIgnored({
				config,
				category: "messages",
				channelId: data.channelId,
				userId: message?.author_id,
				bot: message?.author_bot
			})
		)
			return;

		const reference = await this._referenceVariables({
			config,
			referenceId: message?.reference_id
		});
		const content = message
			? (message.content ?? "")
			: await MessageManager.describeMissing(data.guildId, data.messageId);

		await this._send({
			config,
			category: "messages",
			event: "message_delete",
			variables: {
				...this._messageVariables(data),
				...reference,
				target_id: message?.author_id ?? "",
				target_mention: message ? `<@${message.author_id}>` : "Unknown author",
				message_content: content,
				message_content_short: truncate(content, 1024) || "(No text content)",
				attachment_urls: message?.attachment_urls.join("\n") ?? "",
				attachment_urls_short: truncate(message?.attachment_urls.join("\n") ?? "", 1024)
			}
		});
	}

	/**
	 * Logs actual content edits and updates the stored snapshot for later deletes and transcripts.
	 * Embed-only updates are ignored to avoid link-preview noise.
	 */
	public static async messageUpdate(data: {
		oldMessage: Message | null;
		message: Message | PartialMessage;
	}): Promise<void> {
		const { message } = data;
		if (!message.guildId || message.content === undefined) return;

		const config = await ConfigManager.getGuildConfig(message.guildId);
		const settings = config.data.logging.messages;

		// A forward's text is in what it forwards. Comparing its own empty content with the cached
		// copy would look like an edit that erased it.
		const content = message.messageSnapshots?.length
			? getMessageText(message)
			: message.content;

		// The stored copy is only needed for the log. Without one, just keep the cache current.
		if (!settings.webhooks.length || !settings.events.includes("Update")) {
			await MessageManager.updateContent({
				guildId: message.guildId,
				messageId: message.id,
				content
			});
			return;
		}

		const stored = await MessageManager.get(message.guildId, message.id);
		const previous = data.oldMessage?.content ?? stored?.content ?? (stored ? "" : undefined);

		await MessageManager.updateContent({
			guildId: message.guildId,
			messageId: message.id,
			content
		});

		if (
			!settings.webhooks.length ||
			!settings.events.includes("Update") ||
			previous === content
		)
			return;

		const userId = message.author?.id ?? stored?.author_id;
		const bot = message.author
			? message.author.bot || Boolean(message.webhookId)
			: stored?.author_bot;
		if (
			isLogIgnored({
				config,
				category: "messages",
				channelId: message.channelId,
				userId,
				bot
			})
		)
			return;

		const reference = await this._referenceVariables({
			config,
			referenceId:
				stored?.reference_id ??
				getReplyReferenceId(message) ??
				(data.oldMessage ? getReplyReferenceId(data.oldMessage) : null)
		});

		const attachments = message.attachments;
		const attachmentUrls =
			(attachments
				? getMessageAttachmentURLs({
						attachments,
						messageSnapshots: message.messageSnapshots
					})
				: undefined) ??
			stored?.attachment_urls ??
			[];
		const before =
			previous ?? (await MessageManager.describeMissing(message.guildId, message.id));

		await this._send({
			config,
			category: "messages",
			event: "message_update",
			variables: {
				...this._messageVariables({
					guildId: message.guildId,
					channelId: message.channelId,
					messageId: message.id
				}),
				...reference,
				target_id: userId ?? "",
				target_mention: userId ? `<@${userId}>` : "Unknown author",
				before,
				before_short: truncate(before, 1024) || "(No text content)",
				after: content,
				after_short: truncate(content || "(No text content)", 1024),
				attachment_urls: attachmentUrls.join("\n"),
				attachment_urls_short: truncate(attachmentUrls.join("\n"), 1024)
			}
		});
	}

	/**
	 * Creates a transcript only from non-excluded messages and records a bulk deletion once.
	 */
	public static async messageDeleteBulk(data: {
		guildId: string;
		channelId: string;
		messageIds: readonly string[];
	}): Promise<void> {
		const config = await ConfigManager.getGuildConfig(data.guildId);
		const settings = config.data.logging.messages;
		if (!settings.webhooks.length || !settings.events.includes("BulkDelete")) return;

		if (isLogIgnored({ config, category: "messages", channelId: data.channelId })) return;

		const stored = await MessageManager.getMany(data.guildId, data.messageIds);
		const messages = stored.filter(
			message =>
				message.channel_id === data.channelId &&
				!isLogIgnored({
					config,
					category: "messages",
					channelId: data.channelId,
					userId: message.author_id
				})
		);

		// Unknown authors cannot be checked against user or role exclusions.
		const count =
			settings.ignored_users.length || settings.ignored_roles.length
				? messages.length
				: data.messageIds.length;
		if (!count) return;

		const transcript = await TranscriptManager.create({
			config,
			channelId: data.channelId,
			title: "Messages deleted",
			messages,
			includeReplyContext: !settings.ignored_users.length && !settings.ignored_roles.length
		}).catch(error => {
			captureError(error, "Create a bulk-delete transcript.", {
				guildId: data.guildId,
				channelId: data.channelId
			});

			return null;
		});

		await this._send({
			config,
			category: "messages",
			event: "message_bulk_delete",
			variables: {
				channel_id: data.channelId,
				channel_mention: `<#${data.channelId}>`,
				count: String(count),
				transcript_url: transcript ?? ""
			}
		});
	}

	/**
	 * Logs a completed purge using its existing transcript instead of generating another one.
	 * Member exclusions still filter counts and prevent links from exposing excluded context.
	 *
	 * @param data - The completed purge, its guild settings, and its existing transcript URL.
	 */
	public static async purge(data: {
		config: GuildConfig;
		channelId: string;
		purge: PurgeResult;
		transcriptUrl: string | null;
	}): Promise<void> {
		const { config, channelId, purge } = data;
		if (!purge.deletedIds.length) return;

		if (purge.deletedIds.length === 1) {
			await this.messageDelete({
				guildId: config.id,
				channelId,
				messageId: purge.deletedIds[0]!
			});
			return;
		}

		const settings = config.data.logging.messages;
		if (!settings.webhooks.length || !settings.events.includes("BulkDelete")) return;
		if (isLogIgnored({ config, category: "messages", channelId })) return;

		const messages = purge.messages.filter(
			message =>
				!isLogIgnored({
					config,
					category: "messages",
					channelId,
					userId: message.author_id
				})
		);
		const hasMemberExclusions =
			settings.ignored_users.length > 0 || settings.ignored_roles.length > 0;
		const count = hasMemberExclusions ? messages.length : purge.deletedIds.length;
		if (!count) return;

		let transcriptUrl = data.transcriptUrl;

		if (transcriptUrl && hasMemberExclusions) {
			const canShare = await this._canSharePurgeTranscript({
				config,
				channelId,
				purge,
				messages
			});

			if (!canShare) transcriptUrl = null;
		}

		await this._send({
			config,
			category: "messages",
			event: "message_bulk_delete",
			variables: {
				channel_id: channelId,
				channel_mention: `<#${channelId}>`,
				count: String(count),
				transcript_url: transcriptUrl ?? ""
			}
		});
	}

	/**
	 * Keeps excluded authors and reply context out of a shared purge transcript link.
	 */
	private static async _canSharePurgeTranscript(data: {
		config: GuildConfig;
		channelId: string;
		purge: PurgeResult;
		messages: PurgeResult["messages"];
	}): Promise<boolean> {
		const { config, channelId, purge, messages } = data;
		if (messages.length !== purge.messages.length) return false;

		const referenceIds = [
			...new Set(
				messages.flatMap(message =>
					message.reference_id ? [message.reference_id] : []
				)
			)
		];

		if (!referenceIds.length) return true;

		const references = await MessageManager.getMany(config.id, referenceIds);

		return !references.some(
			reference =>
				reference.channel_id === channelId &&
				isLogIgnored({
					config,
					category: "messages",
					channelId,
					userId: reference.author_id
				})
		);
	}

	/**
	 * Records joins, leaves, nicknames, and member-role changes. A leave is not assumed to be a kick.
	 */
	public static async member(data: {
		event: "Join" | "Leave" | "Update";
		guildId: string;
		userId: string;
		member: Member | null;
		before?: Member | null;
	}): Promise<void> {
		const config = await ConfigManager.getGuildConfig(data.guildId);
		const settings = config.data.logging.members;
		if (!settings.webhooks.length || !settings.events.includes(data.event)) return;

		const roles = [...(data.member?.roles ?? []), ...(data.before?.roles ?? [])];
		const user = data.member?.user ?? client.state.users.get(data.userId);
		if (
			isLogIgnored({
				config,
				category: "members",
				userId: data.userId,
				roles,
				bot: user?.bot
			})
		)
			return;

		const before = data.before ? this._memberValues(data.before) : null;
		const after = data.member ? this._memberValues(data.member) : null;
		if (
			data.event === "Update" &&
			(!before || !after || JSON.stringify(before) === JSON.stringify(after))
		)
			return;

		const accountCreatedTimestamp = Math.floor(
			DiscordSnowflake.timestampFrom(data.userId) / 1000
		);
		const joinedTimestamp = data.member?.joinedAt
			? Math.floor(data.member.joinedAt.getTime() / 1000)
			: null;
		const roleMentions = (data.member?.roles ?? []).map(id => `<@&${id}>`).join(" ");

		const variables = {
			target_name: data.member?.displayName ?? user?.displayName ?? "Unknown member",
			target_avatar_url: data.member?.displayAvatarURL() ?? user?.displayAvatarURL() ?? "",
			account_created_timestamp: String(accountCreatedTimestamp),
			joined_timestamp: joinedTimestamp === null ? "" : String(joinedTimestamp),
			member_roles: truncate(roleMentions, 1024),
			target_id: data.userId,
			target_mention: `<@${data.userId}>`
		};

		if (data.event === "Update") {
			await this._send({
				config,
				category: "members",
				event: "member_update",
				variables: { ...variables, ...this._changeVariables({ before, after }) }
			});
			return;
		}

		await this._send({
			config,
			category: "members",
			event: data.event === "Join" ? "member_join" : "member_leave",
			variables
		});
	}

	/**
	 * Records role changes with the old and new permissions, color, and presentation settings.
	 */
	public static async role(data: {
		event: "Create" | "Update" | "Delete";
		guildId: string;
		roleId: string;
		role: Role | null;
		before?: Role | null;
	}): Promise<void> {
		const config = await ConfigManager.getGuildConfig(data.guildId);
		const settings = config.data.logging.roles;
		if (
			!settings.webhooks.length ||
			!settings.events.includes(data.event) ||
			settings.ignored_roles.includes(data.roleId)
		)
			return;

		const before = data.before ? this._roleValues(data.before) : null;
		const after = data.role ? this._roleValues(data.role) : null;
		if (
			data.event === "Update" &&
			(!before || !after || JSON.stringify(before) === JSON.stringify(after))
		)
			return;

		const variables = {
			target_name: data.role?.name ?? "Unknown role",
			target_id: data.roleId,
			target_mention: `<@&${data.roleId}>`
		};

		if (data.event === "Update") {
			await this._send({
				config,
				category: "roles",
				event: "role_update",
				variables: { ...variables, ...this._changeVariables({ before, after }) }
			});
		} else if (data.event === "Create") {
			const snapshot = this._describe(after);

			await this._send({
				config,
				category: "roles",
				event: "role_create",
				variables: {
					...variables,
					after: snapshot,
					after_short: truncate(snapshot, 1024)
				}
			});
		} else {
			const snapshot = this._describe(after);

			await this._send({
				config,
				category: "roles",
				event: "role_delete",
				variables: {
					...variables,
					before: snapshot,
					before_short: truncate(snapshot, 1024)
				}
			});
		}
	}

	/**
	 * Records guild channels, including threads, with category and parent-channel exclusions.
	 */
	public static async channel(data: {
		event: "Create" | "Update" | "Delete";
		channel: Channel | null;
		before?: Channel | null;
	}): Promise<void> {
		const channel = data.channel;
		if (!channel?.isGuildBased()) return;

		const config = await ConfigManager.getGuildConfig(channel.guildId);
		const settings = config.data.logging.channels;
		if (!settings.webhooks.length || !settings.events.includes(data.event)) return;

		if (isLogIgnored({ config, category: "channels", channelId: channel.id, channel }))
			return;

		// Discord sends placeholders for a channel Repaint can't view. An update compares two sets of
		// settings, so with either made of placeholders, as when Repaint loses or regains sight of a
		// channel, there's no telling what changed. A creation or deletion is still logged.
		const isHidden = isHiddenChannel(channel);
		const wasHidden = data.before ? isHiddenChannel(data.before) : false;
		if (data.event === "Update" && (isHidden || wasHidden)) return;

		const before = data.before && !isHidden ? this._channelValues(data.before) : null;
		const after = isHidden ? null : this._channelValues(channel);
		if (
			data.event === "Update" &&
			(!before || JSON.stringify(before) === JSON.stringify(after))
		)
			return;

		const variables = {
			target_name: isHidden ? HIDDEN_CHANNEL_NAME : (channel.name ?? "Unknown channel"),
			target_id: channel.id,
			target_mention: `<#${channel.id}>`,
			channel_id: channel.id,
			channel_mention: `<#${channel.id}>`
		};

		if (data.event === "Update") {
			await this._send({
				config,
				category: "channels",
				event: "channel_update",
				variables: { ...variables, ...this._changeVariables({ before, after }) }
			});
		} else if (data.event === "Create") {
			const snapshot = isHidden ? HIDDEN_CHANNEL_SETTINGS : this._describe(after);

			await this._send({
				config,
				category: "channels",
				event: "channel_create",
				variables: {
					...variables,
					after: snapshot,
					after_short: truncate(snapshot, 1024)
				}
			});
		} else {
			const snapshot = isHidden ? HIDDEN_CHANNEL_SETTINGS : this._describe(after);

			await this._send({
				config,
				category: "channels",
				event: "channel_delete",
				variables: {
					...variables,
					before: snapshot,
					before_short: truncate(snapshot, 1024)
				}
			});
		}
	}

	/**
	 * Reads one stored reply target without REST requests or recursive reference expansion.
	 * Missing, cross-guild, and excluded references leave the primary log untouched.
	 */
	private static async _referenceVariables(data: {
		config: GuildConfig;
		referenceId?: string | null;
	}): Promise<ReferenceVariables> {
		const empty: ReferenceVariables = {
			has_reference: false,
			reference_id: "",
			reference_author_id: "",
			reference_author_mention: "",
			reference_channel_id: "",
			reference_channel_mention: "",
			reference_content: "",
			reference_content_short: "",
			reference_attachment_urls: "",
			reference_attachment_urls_short: "",
			reference_url: "",
			reference_created_at: ""
		};
		if (!data.referenceId) return empty;

		const reference = await MessageManager.get(data.config.id, data.referenceId).catch(
			error => {
				captureError(error, "Load a message log reference.", {
					guildId: data.config.id,
					referenceId: data.referenceId
				});

				return null;
			}
		);

		if (
			!reference ||
			isLogIgnored({
				config: data.config,
				category: "messages",
				channelId: reference.channel_id,
				userId: reference.author_id
			})
		)
			return empty;

		const attachmentUrls = reference.attachment_urls.join("\n");

		return {
			has_reference: true,
			reference_id: reference.id,
			reference_author_id: reference.author_id,
			reference_author_mention: `<@${reference.author_id}>`,
			reference_channel_id: reference.channel_id,
			reference_channel_mention: `<#${reference.channel_id}>`,
			reference_content: reference.content ?? "",
			reference_content_short: truncate(reference.content || "(No text content)", 1024),
			reference_attachment_urls: attachmentUrls,
			reference_attachment_urls_short: truncate(attachmentUrls, 1024),
			reference_url: `https://discord.com/channels/${data.config.id}/${reference.channel_id}/${reference.id}`,
			reference_created_at: reference.created_at.toISOString()
		};
	}

	/**
	 * Delivers an event with its complete, event-specific variable contract.
	 */
	private static async _send(
		data: LogData & {
			config: GuildConfig;
			category: Category;
		}
	): Promise<void> {
		await sendLog({
			config: data.config,
			category: data.category,
			key: `logging.${data.event}`,
			variables: { event: data.event, ...data.variables }
		});
	}

	/**
	 * Captures both snapshots and their field-sized summaries for update responses.
	 */
	private static _changeVariables(data: {
		before: Record<string, string> | null;
		after: Record<string, string> | null;
	}): ChangeVariables {
		const before = this._describe(data.before);
		const after = this._describe(data.after);

		return {
			before,
			before_short: truncate(before, 1024),
			after,
			after_short: truncate(after, 1024),
			changes: this._changes(data.before, data.after)
		};
	}

	/**
	 * Builds links and source-channel variables without a REST lookup.
	 */
	private static _messageVariables(data: {
		guildId: string;
		channelId: string;
		messageId: string;
	}): Pick<
		ResponseRenderVariables<"logging.message_delete">,
		"message_id" | "message_url" | "channel_id" | "channel_mention"
	> {
		return {
			message_id: data.messageId,
			channel_id: data.channelId,
			channel_mention: `<#${data.channelId}>`,
			message_url: `https://discord.com/channels/${data.guildId}/${data.channelId}/${data.messageId}`
		};
	}

	/**
	 * Bounds captured text so the built-in edit embed fits Discord limits.
	 */
	private static _text(value: string): string {
		return truncate(value, 1500);
	}

	/**
	 * Selects membership settings while excluding presence and profile noise.
	 */
	private static _memberValues(member: Member): Record<string, string> {
		const roles = [...member.roles]
			.sort()
			.map(id => `<@&${id}>`)
			.join(", ");

		return {
			Nickname: member.nickname ?? "None",
			Roles: roles || "None"
		};
	}

	/**
	 * Selects meaningful role settings while excluding reorder-only gateway updates.
	 */
	private static _roleValues(role: Role): Record<string, string> {
		const colors = Object.entries(role.colors).map(([name, color]) => {
			const value = color === null ? "None" : `#${color.toString(16).padStart(6, "0")}`;

			return `${name}: ${value}`;
		});

		return {
			Name: role.name,
			Permissions: role.permissions.toArray().join(", ") || "None",
			Colors: colors.join(", "),
			"Shown separately": role.hoist ? "Yes" : "No",
			Mentionable: role.mentionable ? "Yes" : "No",
			Icon: role.icon ?? role.unicodeEmoji ?? "None"
		};
	}

	/**
	 * Selects channel settings while excluding activity counters and last-message IDs.
	 */
	private static _channelValues(channel: Channel): Record<string, string> {
		const values = channel.toJSON() as Record<string, unknown>;
		const labels: Record<string, string> = {
			name: "Name",
			type: "Type",
			parentId: "Parent channel",
			topic: "Topic",
			nsfw: "Age restricted",
			rateLimitPerUser: "Slowmode (seconds)",
			bitrate: "Bitrate",
			userLimit: "User limit",
			permissionOverwrites: "Permission overwrites",
			threadMetadata: "Thread settings",
			availableTags: "Tags",
			defaultReactionEmoji: "Default reaction"
		};
		const formatted: Record<string, string> = {};

		for (const [key, label] of Object.entries(labels)) {
			if (!(key in values)) continue;

			const value = values[key];

			formatted[label] = this._formatChannelValue(key, value);
		}

		return formatted;
	}

	/**
	 * Formats one captured channel setting for a log response.
	 */
	private static _formatChannelValue(key: string, value: unknown): string {
		if (value === null || value === undefined) return "None";
		if (key === "type" && typeof value === "number")
			return ChannelType[value].replace(/([a-z])([A-Z])/g, "$1 $2");
		if (key === "parentId" && typeof value === "string") return `<#${value}>`;
		if (typeof value === "boolean") return value ? "Yes" : "No";
		if (typeof value === "object") return JSON.stringify(value);

		return String(value) || "None";
	}

	/**
	 * Formats a bounded entity snapshot for create and delete logs.
	 */
	private static _describe(values: Record<string, string> | null): string {
		if (!values) return "Previous values unavailable.";

		const lines = Object.entries(values).map(([key, value]) => `**${key}:** ${value}`);

		return this._text(lines.join("\n"));
	}

	/**
	 * Formats only changed settings, with their previous and current values.
	 */
	private static _changes(
		before: Record<string, string> | null,
		after: Record<string, string> | null
	): string {
		if (!before || !after) return "Previous values unavailable.";

		const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
		const changes = keys
			.filter(key => before[key] !== after[key])
			.map(key => {
				const previous = this._text(before[key] ?? "None");
				const current = this._text(after[key] ?? "None");

				return `**${key}:** ${previous} → ${current}`;
			});

		return this._text(changes.join("\n"));
	}
}
