import type {
	APIGuildMemberNoUser,
	APIMessage,
	GatewayMessageUpdateDispatchData,
	MessageType,
	Snowflake
} from "@discordjs/core";

import type { MessageFlagsBitField } from "../bitfields/index.js";
import type { Guild, Member } from "../guilds/index.js";
import type { User } from "../users/index.js";
import type { Attachment } from "./Attachment.js";
import type { Channel } from "../channels/index.js";
import type { MessageComponent } from "./components/index.js";
import type { Embed } from "./embeds/index.js";
import type {
	ChannelMention,
	MessageActivity,
	MessageCall,
	MessageReference,
	Reaction,
	RoleSubscriptionData,
	SharedClientTheme
} from "./Components.js";
import type {
	MessageApplication,
	MessageInteraction,
	MessageInteractionMetadata,
	MessageResolvedData,
	MessageSnapshot,
	Poll,
	Sticker,
	StickerItem
} from "./Related.js";
import type { SerializableStructure, SerializedStructure } from "../Utils.js";

/**
 * Complete Discord message data with optional guild context supplied by a
 * gateway event or REST route.
 */
export type MessagePayload = APIMessage & {
	/**
	 * The guild containing the message, when applicable.
	 */
	guild_id?: Snowflake | null;

	/**
	 * The author's guild member data supplied by gateway message events.
	 */
	member?: APIGuildMemberNoUser;
};

/**
 * A partial message update where only identity and channel context are
 * guaranteed.
 */
export type MessagePatchPayload = Omit<Partial<GatewayMessageUpdateDispatchData>, "guild_id"> &
	Pick<GatewayMessageUpdateDispatchData, "id" | "channel_id"> & {
		/** Known guild context, null for a known DM, or omitted when unknown. */
		guild_id?: Snowflake | null;
	};

/**
 * A Discord message with normalized collections and processed related data.
 */
export type Message = SerializableStructure & {
	/**
	 * The message ID.
	 */
	id: Snowflake;

	/**
	 * The channel containing the message.
	 */
	channelId: Snowflake;

	/**
	 * The guild containing the message; null for a known DM, undefined when channel context is unknown.
	 */
	guildId: Snowflake | null | undefined;

	/**
	 * The cached guild containing the message.
	 */
	readonly guild: Guild | null;

	/**
	 * The cached channel containing the message.
	 */
	readonly channel: Channel | null;

	/**
	 * The URL that opens the message in Discord, or null when its guild/DM context is unknown.
	 */
	readonly url: string | null;

	/**
	 * The timestamp encoded in the message ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the message ID.
	 */
	createdAt: Date;

	/**
	 * The message author.
	 */
	author: User;

	/**
	 * The author's guild member data for a guild message.
	 */
	member: Member | null;

	/**
	 * The message content.
	 */
	content: string;

	/**
	 * The timestamp at which the message was last edited.
	 */
	editedTimestamp: number | null;

	/**
	 * The date at which the message was last edited.
	 */
	editedAt: Date | null;

	/**
	 * Whether the message was sent using text-to-speech.
	 */
	tts: boolean;

	/**
	 * Whether the message mentions everyone.
	 */
	mentionEveryone: boolean;

	/**
	 * Users mentioned by the message.
	 */
	mentions: User[];

	/**
	 * IDs of roles mentioned by the message.
	 */
	mentionRoleIds: Snowflake[];

	/**
	 * Public channels mentioned by a crossposted message.
	 */
	mentionChannels: ChannelMention[];

	/**
	 * Files attached to the message.
	 */
	attachments: Attachment[];

	/**
	 * Embeds attached to the message.
	 */
	embeds: Embed[];

	/**
	 * Reactions attached to the message.
	 */
	reactions: Reaction[];

	/**
	 * The nonce used for optimistic message sending.
	 */
	nonce: number | string | null;

	/**
	 * Whether the message is pinned.
	 */
	pinned: boolean;

	/**
	 * The webhook that sent the message.
	 */
	webhookId: Snowflake | null;

	/**
	 * The message type.
	 */
	type: MessageType;

	/**
	 * Rich Presence activity attached to the message.
	 */
	activity: MessageActivity | null;

	/**
	 * Application data attached to the message.
	 */
	application: MessageApplication | null;

	/**
	 * The application associated with the message.
	 */
	applicationId: Snowflake | null;

	/**
	 * The message's reference to another message.
	 */
	messageReference: MessageReference | null;

	/**
	 * The message flags.
	 */
	flags: MessageFlagsBitField;

	/**
	 * The referenced message when Discord included it and it still exists.
	 */
	referencedMessage: Message | null;

	/**
	 * Metadata for the interaction that produced the message.
	 */
	interactionMetadata: MessageInteractionMetadata | null;

	/**
	 * Deprecated interaction data attached to the message.
	 */
	interaction: MessageInteraction | null;

	/**
	 * The thread started from the message.
	 */
	thread: Channel | null;

	/**
	 * Components displayed by the message.
	 */
	components: MessageComponent[];

	/**
	 * Sticker items attached to the message.
	 */
	stickerItems: StickerItem[];

	/**
	 * Deprecated complete sticker payloads attached to the message.
	 */
	stickers: Sticker[];

	/**
	 * The approximate position of the message in a thread.
	 */
	position: number | null;

	/**
	 * Role subscription data attached to the message.
	 */
	roleSubscriptionData: RoleSubscriptionData | null;

	/**
	 * Entities resolved for interaction data attached to the message.
	 */
	resolved: MessageResolvedData | null;

	/**
	 * The poll attached to the message.
	 */
	poll: Poll | null;

	/**
	 * Forwarded message snapshots attached to the message.
	 */
	messageSnapshots: MessageSnapshot[];

	/**
	 * Call data attached to the message.
	 */
	call: MessageCall | null;

	/**
	 * A custom client theme shared through the message.
	 */
	sharedClientTheme: SharedClientTheme | null;

	/**
	 * Returns the message's JSON-safe stored representation.
	 *
	 * @returns The serialized message.
	 */
	toJSON(): MessageJSON;

	/**
	 * @returns Whether this message was created in a guild.
	 */
	inGuild(): this is GuildMessage;

	/**
	 * @returns Whether this message was created outside a guild.
	 */
	inDM(): this is DMMessage;

	/**
	 * Returns the message content.
	 *
	 * @returns The message content.
	 */
	toString(): string;
};

/** The JSON-safe representation returned by {@link Message.toJSON}. */
export type MessageJSON = SerializedStructure<Omit<Message, "guild" | "channel">>;

/**
 * A message created in a guild channel.
 */
export type GuildMessage = Message & {
	/**
	 * The guild containing the message.
	 */
	guildId: Snowflake;
};

/**
 * A message created outside a guild.
 */
export type DMMessage = Message & {
	/**
	 * DM messages do not have a guild ID.
	 */
	guildId: null;

	/**
	 * DM messages do not have guild-member data.
	 */
	member: null;
};

/**
 * A transient message structure created from an incomplete update payload.
 */
export type PartialMessage = Pick<
	Message,
	"id" | "channelId" | "guildId" | "createdTimestamp" | "createdAt"
> &
	Partial<Omit<Message, "id" | "channelId" | "guildId" | "createdTimestamp" | "createdAt">>;
