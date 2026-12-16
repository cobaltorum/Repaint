import {
	APIGuild,
	APIGuildMember,
	APIOverwrite,
	APIRole,
	ChannelType,
	GuildDefaultMessageNotifications,
	GuildExplicitContentFilter,
	GuildMFALevel,
	GuildNSFWLevel,
	GuildPremiumTier,
	GuildSystemChannelFlags,
	GuildVerificationLevel,
	MessageType,
	OverwriteType,
	Routes,
	Snowflake
} from "@discordjs/core";
import { DiscordAPIError, RawFile, RequestData, RequestMethod } from "@discordjs/rest";
import {
	Client,
	GuildChannel,
	GuildMessage,
	Member,
	MessagePayload,
	Role
} from "@repaint/discord-core";
import { vi } from "vitest";

/** The server the fixtures build. */
export const GUILD_ID = "100000000000000001";

/** Who owns it. */
export const OWNER_ID = "300000000000000001";

/** The bot's own user. */
export const BOT_ID = "900000000000000001";

/**
 * A request the bot sent to Discord.
 */
export interface DiscordRequest {
	readonly method: RequestMethod;
	readonly route: string;
	readonly body: unknown;
	readonly reason: string | undefined;

	/** The files uploaded with it. */
	readonly files?: readonly RawFile[];
}

/**
 * Answers one kind of request, or throws as Discord would refuse it.
 */
export type DiscordAnswer = (request: DiscordRequest) => unknown;

/**
 * A Discord client that never connects, holding a server built from Discord's own payloads, so
 * permissions, roles and members behave as they do in production. Requests it would send to
 * Discord are recorded and answered here instead.
 */
export class TestDiscord {
	public readonly client: Client;

	/** Every request sent, oldest first. */
	public readonly requests: DiscordRequest[] = [];

	private readonly _answers = new Map<string, DiscordAnswer>();

	/** Each member as Discord sends them, by member route, so edits can be answered. */
	private readonly _members = new Map<string, APIGuildMember>();

	private _nextId = 1n;

	public constructor() {
		// Without DISCORD_SHARD_COUNT it joins no sharding manager, and without a token or login it
		// never reaches Discord.
		this.client = new Client({});
		// Discord sends the bot's own user on READY; the client stores it the same way.
		Object.defineProperty(this.client, "user", {
			value: this.client.state.users.upsert(BOT_ID, user(BOT_ID, true)),
			configurable: true
		});
		this.client.state.guilds.upsert(GUILD_ID, guild());
		this.role({ id: GUILD_ID, name: "@everyone", position: 0, permissions: 0n });

		for (const method of Object.values(RequestMethod)) {
			const name = method.toLowerCase() as Lowercase<RequestMethod>;

			vi.spyOn(this.client.rest, name).mockImplementation(
				async (route: string, options?: RequestData) =>
					this._send(method, route, options)
			);
		}
	}

	/**
	 * Adds a message, as the gateway would deliver it.
	 *
	 * @param data Who sent it, where, what it says and what it replies to.
	 * @returns The message.
	 */
	public message(data: {
		readonly authorId: Snowflake;
		readonly channelId: Snowflake;
		readonly content: string;
		readonly replyTo?: GuildMessage;
	}): GuildMessage {
		const id = this._id();
		const replied = data.replyTo;
		const created = this.client.state.messages.upsert(id, {
			...messagePayload(id, data.channelId, data.authorId, data.content),
			...(replied && {
				type: MessageType.Reply,
				message_reference: { message_id: replied.id, channel_id: replied.channelId },
				referenced_message: messagePayload(
					replied.id,
					replied.channelId,
					replied.author.id,
					replied.content
				)
			})
		});

		if (!created.inGuild()) throw new Error("The message wasn't placed in the server.");
		return created;
	}

	/**
	 * Lets the bot post through a webhook, as Discord does when it exists.
	 *
	 * @param url The webhook's URL, as the dashboard saves it.
	 */
	public webhook(url: string): void {
		const [id, token] = new URL(url).pathname.split("/").slice(-2);

		this.answer(RequestMethod.Post, Routes.webhook(id!, token!), request =>
			messagePayload(
				this._id(),
				"700000000000000002",
				id!,
				String((request.body as { content?: string }).content ?? "")
			)
		);
	}

	/**
	 * Sets how Discord answers a request.
	 *
	 * @param method The request method.
	 * @param route The route, such as `/guilds/1/bans/2`.
	 * @param answer The answer, or what builds it.
	 */
	public answer(method: RequestMethod, route: string, answer: DiscordAnswer): void {
		this._answers.set(`${method} ${route}`, answer);
	}

	/**
	 * Gets the requests sent with one method to one route.
	 *
	 * @param method The request method.
	 * @param route The route.
	 * @returns The requests, oldest first.
	 */
	public sent(method: RequestMethod, route: string): DiscordRequest[] {
		return this.requests.filter(
			request => request.method === method && request.route === route
		);
	}

	/**
	 * Adds a role, or replaces the one with the same ID.
	 *
	 * @param data Its ID, position and permissions.
	 * @returns The role.
	 */
	public role(data: {
		readonly id?: Snowflake;
		readonly name?: string;
		readonly position: number;
		readonly permissions?: bigint;
	}): Role {
		const payload: APIRole & { guild_id: Snowflake } = {
			id: data.id ?? this._id(),
			guild_id: GUILD_ID,
			name: data.name ?? "Role",
			color: 0,
			colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
			hoist: false,
			position: data.position,
			permissions: String(data.permissions ?? 0n),
			managed: false,
			mentionable: false,
			flags: 0
		};

		return this.client.state.upsertRole(payload);
	}

	/**
	 * Adds a member.
	 *
	 * @param data Their ID, roles, and when their timeout ends.
	 * @returns The member.
	 */
	public member(
		data: {
			readonly id?: Snowflake;
			readonly roles?: readonly Role[];
			readonly timeoutUntil?: Date | null;
			readonly bot?: boolean;
		} = {}
	): Member {
		const id = data.id ?? this._id();
		const payload: APIGuildMember = {
			user: user(id, data.bot ?? false),
			roles: (data.roles ?? []).map(role => role.id),
			joined_at: "2026-01-01T00:00:00.000Z",
			communication_disabled_until: data.timeoutUntil?.toISOString() ?? null,
			flags: 0,
			deaf: false,
			mute: false
		};

		this._members.set(Routes.guildMember(GUILD_ID, id), payload);
		return this.client.state.members.upsert(`${GUILD_ID}:${id}`, {
			...payload,
			guild_id: GUILD_ID
		});
	}

	/**
	 * Adds a text channel.
	 *
	 * @param overwrites Its permission overwrites, by role or member.
	 * @returns The channel.
	 */
	public channel(
		overwrites: readonly {
			readonly id: Snowflake;
			readonly member?: boolean;
			readonly allow?: bigint;
			readonly deny?: bigint;
		}[] = []
	): GuildChannel {
		const id = this._id();
		const permission_overwrites: APIOverwrite[] = overwrites.map(overwrite => ({
			id: overwrite.id,
			type: overwrite.member ? OverwriteType.Member : OverwriteType.Role,
			allow: String(overwrite.allow ?? 0n),
			deny: String(overwrite.deny ?? 0n)
		}));
		const channel = this.client.state.channels.upsert(id, {
			id,
			type: ChannelType.GuildText,
			guild_id: GUILD_ID,
			name: "general",
			position: 0,
			permission_overwrites,
			nsfw: false,
			parent_id: null,
			topic: null,
			last_message_id: null,
			rate_limit_per_user: 0
		});

		if (!channel.isGuildBased())
			throw new Error("The fixture channel isn't a server channel.");

		return channel;
	}

	/**
	 * Records a request and answers it. Reads Discord has no answer for get a 404, as for a
	 * missing ban or member; anything else succeeds with no body.
	 *
	 * @param method The request method.
	 * @param route The route.
	 * @param options The request's body and audit log reason.
	 * @returns The answer.
	 */
	private async _send(
		method: RequestMethod,
		route: string,
		options: RequestData | undefined
	): Promise<unknown> {
		const request = {
			method,
			route,
			body: options?.body,
			reason: options?.reason,
			files: options?.files
		};
		this.requests.push(request);

		const answer = this._answers.get(`${method} ${route}`);
		if (answer) return answer(request);

		// Discord answers a member read with the member, and an edit with the edited member.
		const member = this._members.get(route);
		if (method === RequestMethod.Get && member) return member;
		if (method === RequestMethod.Patch && member) {
			const edited = { ...member, ...(options?.body as Partial<APIGuildMember>) };
			this._members.set(route, edited);
			return edited;
		}
		if (method === RequestMethod.Get) throw discordError(request, 404, 10_000, "Unknown");

		return undefined;
	}

	/**
	 * Makes a fresh snowflake.
	 *
	 * @returns The ID.
	 */
	private _id(): Snowflake {
		return String(500_000_000_000_000_000n + this._nextId++);
	}
}

/**
 * A message payload.
 *
 * @param id Its ID.
 * @param channelId Where it was sent.
 * @param authorId Who sent it.
 * @param content What it says.
 * @returns The payload.
 */
function messagePayload(
	id: Snowflake,
	channelId: Snowflake,
	authorId: Snowflake,
	content: string
): MessagePayload {
	return {
		id,
		guild_id: GUILD_ID,
		channel_id: channelId,
		author: user(authorId, false),
		content,
		timestamp: "2026-01-01T00:00:00.000Z",
		edited_timestamp: null,
		tts: false,
		mention_everyone: false,
		mentions: [],
		mention_roles: [],
		attachments: [],
		embeds: [],
		pinned: false,
		type: MessageType.Default
	};
}

/**
 * Builds the error Discord's client throws when Discord refuses a request.
 *
 * @param request The refused request.
 * @param status The HTTP status.
 * @param code Discord's error code.
 * @param message Discord's message.
 * @returns The error.
 */
export function discordError(
	request: DiscordRequest,
	status: number,
	code: number,
	message: string
): DiscordAPIError {
	return new DiscordAPIError({ code, message }, code, status, request.method, request.route, {
		body: request.body
	});
}

/**
 * A user payload.
 *
 * @param id The user's ID.
 * @param bot Whether they're a bot.
 * @returns The payload.
 */
function user(id: Snowflake, bot: boolean) {
	return {
		id,
		username: `user${id.slice(-4)}`,
		global_name: null,
		discriminator: "0",
		avatar: null,
		bot
	};
}

/**
 * The fixture server's payload.
 *
 * @returns The payload.
 */
function guild(): APIGuild {
	return {
		id: GUILD_ID,
		name: "Test server",
		icon: null,
		splash: null,
		discovery_splash: null,
		owner_id: OWNER_ID,
		region: "",
		afk_channel_id: null,
		afk_timeout: 60,
		verification_level: GuildVerificationLevel.None,
		default_message_notifications: GuildDefaultMessageNotifications.OnlyMentions,
		explicit_content_filter: GuildExplicitContentFilter.Disabled,
		roles: [],
		emojis: [],
		features: [],
		mfa_level: GuildMFALevel.None,
		application_id: null,
		system_channel_id: null,
		system_channel_flags: GuildSystemChannelFlags.SuppressJoinNotifications,
		rules_channel_id: null,
		vanity_url_code: null,
		description: null,
		banner: null,
		premium_tier: GuildPremiumTier.None,
		preferred_locale: "en-US" as APIGuild["preferred_locale"],
		public_updates_channel_id: null,
		nsfw_level: GuildNSFWLevel.Default,
		stickers: [],
		premium_progress_bar_enabled: false,
		hub_type: null,
		safety_alerts_channel_id: null,
		incidents_data: null
	};
}
