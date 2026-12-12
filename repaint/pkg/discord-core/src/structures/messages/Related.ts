import type {
	ApplicationIntegrationType,
	ChannelType,
	InteractionType,
	PollLayoutType,
	Snowflake,
	StickerFormatType,
	StickerType
} from "@discordjs/core";

import type {
	ApplicationFlagsBitField,
	MessageFlagsBitField,
	PermissionsBitField
} from "../bitfields/index.js";
import type { Channel, ThreadMetadata } from "../channels/index.js";
import type { Member, Role } from "../guilds/index.js";
import type { User } from "../users/index.js";
import type { Attachment } from "./Attachment.js";
import type { MessageEmoji } from "./Components.js";
import type { Message } from "./Message.js";
import type { MessageComponent } from "./components/index.js";
import type { Embed } from "./embeds/index.js";
import type { Serialized } from "../Utils.js";

/**
 * Useful application data attached to a message or stream clip.
 */
export type MessageApplication = {
	/**
	 * The application ID when Discord supplies it.
	 */
	id: Snowflake | null;

	/**
	 * The application name when Discord supplies it.
	 */
	name: string | null;

	/**
	 * The application description when Discord supplies it.
	 */
	description: string | null;

	/**
	 * The application icon hash.
	 */
	icon: string | null;

	/**
	 * The application's cover image hash.
	 */
	coverImage: string | null;

	/**
	 * The application's store URL slug.
	 */
	slug: string | null;

	/**
	 * The application's public flags.
	 */
	flags: ApplicationFlagsBitField | null;

	/**
	 * The bot user associated with the application.
	 */
	bot: User | null;

	/**
	 * The application owner.
	 */
	owner: User | null;

	/**
	 * Whether anyone can add the application's bot to guilds.
	 */
	botPublic: boolean | null;

	/**
	 * Whether the bot requires the complete OAuth2 code grant flow.
	 */
	botRequireCodeGrant: boolean | null;

	/**
	 * RPC origin URLs configured for the application.
	 */
	rpcOrigins: string[];

	/**
	 * Tags describing the application.
	 */
	tags: string[];
};

/** The JSON-safe representation of a message application. */
export type MessageApplicationJSON = Serialized<MessageApplication>;

/**
 * A partial emoji displayed by a poll.
 */
export type PollEmoji = MessageEmoji;

/**
 * Text and emoji displayed by a poll question or answer.
 */
export type PollMedia = {
	/**
	 * The displayed text.
	 */
	text: string | null;

	/**
	 * The displayed emoji.
	 */
	emoji: PollEmoji | null;
};

/**
 * One answer available in a poll.
 */
export type PollAnswer = {
	/**
	 * The sequential answer ID.
	 */
	id: number;

	/**
	 * The content displayed for the answer.
	 */
	media: PollMedia;
};

/**
 * Vote totals for one poll answer.
 */
export type PollAnswerCount = {
	/**
	 * The answer ID.
	 */
	id: number;

	/**
	 * The number of votes for the answer.
	 */
	count: number;

	/**
	 * Whether the current user voted for the answer.
	 */
	meVoted: boolean;
};

/**
 * Results attached to a poll.
 */
export type PollResults = {
	/**
	 * Whether Discord has finalized the vote counts.
	 */
	finalized: boolean;

	/**
	 * Vote counts for each answer.
	 */
	answerCounts: PollAnswerCount[];
};

/**
 * A poll attached to a message.
 */
export type Poll = {
	/**
	 * The poll question.
	 */
	question: PollMedia;

	/**
	 * Answers available in the poll.
	 */
	answers: PollAnswer[];

	/**
	 * The timestamp at which the poll expires.
	 */
	expiresTimestamp: number | null;

	/**
	 * The date at which the poll expires.
	 */
	expiresAt: Date | null;

	/**
	 * Whether voters may select multiple answers.
	 */
	allowMultiselect: boolean;

	/**
	 * The poll layout type.
	 */
	layoutType: PollLayoutType;

	/**
	 * Vote results when Discord supplies them.
	 */
	results: PollResults | null;
};

/**
 * A compact sticker attached to a message.
 */
export type StickerItem = {
	/**
	 * The sticker ID.
	 */
	id: Snowflake;

	/**
	 * The sticker name.
	 */
	name: string;

	/**
	 * The sticker format.
	 */
	formatType: StickerFormatType;
};

/**
 * Complete legacy sticker data attached to a message.
 */
export type Sticker = StickerItem & {
	/**
	 * The standard sticker pack ID.
	 */
	packId: Snowflake | null;

	/**
	 * The sticker description.
	 */
	description: string | null;

	/**
	 * Search terms or the related Unicode emoji name.
	 */
	tags: string;

	/**
	 * The sticker type.
	 */
	type: StickerType;

	/**
	 * Whether the sticker is currently available.
	 */
	available: boolean;

	/**
	 * The guild that owns the sticker.
	 */
	guildId: Snowflake | null;

	/**
	 * The user who uploaded the sticker.
	 */
	user: User | null;

	/**
	 * The sticker's sort position in its standard pack.
	 */
	sortValue: number | null;
};

/**
 * Fields shared by every message interaction metadata variant.
 */
export type BaseMessageInteractionMetadata<Type extends InteractionType> = {
	/**
	 * The interaction ID.
	 */
	id: Snowflake;

	/**
	 * The interaction type.
	 */
	type: Type;

	/**
	 * The user who triggered the interaction.
	 */
	user: User;

	/**
	 * Installation owners keyed by integration type.
	 */
	authorizingIntegrationOwners: Partial<Record<ApplicationIntegrationType, Snowflake>>;

	/**
	 * The original response message for a follow-up.
	 */
	originalResponseMessageId: Snowflake | null;
};

/**
 * Metadata for an application-command interaction.
 */
export type ApplicationCommandInteractionMetadata =
	BaseMessageInteractionMetadata<InteractionType.ApplicationCommand> & {
		/**
		 * The target of a user context-menu command.
		 */
		targetUser: User | null;

		/**
		 * The target of a message context-menu command.
		 */
		targetMessageId: Snowflake | null;
	};

/**
 * Metadata for a message-component interaction.
 */
export type MessageComponentInteractionMetadata =
	BaseMessageInteractionMetadata<InteractionType.MessageComponent> & {
		/**
		 * The message that contained the interacted component.
		 */
		interactedMessageId: Snowflake;
	};

/**
 * Metadata for a modal-submit interaction.
 */
export type ModalSubmitInteractionMetadata =
	BaseMessageInteractionMetadata<InteractionType.ModalSubmit> & {
		/**
		 * Metadata for the interaction that opened the modal.
		 */
		triggeringInteractionMetadata:
			ApplicationCommandInteractionMetadata | MessageComponentInteractionMetadata;
	};

/**
 * Metadata for the interaction that produced a message.
 */
export type MessageInteractionMetadata =
	| ApplicationCommandInteractionMetadata
	| MessageComponentInteractionMetadata
	| ModalSubmitInteractionMetadata;

/**
 * Deprecated interaction data attached to a message.
 */
export type MessageInteraction = {
	/**
	 * The interaction ID.
	 */
	id: Snowflake;

	/**
	 * The interaction type.
	 */
	type: InteractionType;

	/**
	 * The invoked command name, including subcommands.
	 */
	name: string;

	/**
	 * The user who invoked the interaction.
	 */
	user: User;

	/**
	 * The invoking user's guild member data.
	 */
	member: Member | null;
};

/**
 * The subset of message data stored in a forwarded snapshot.
 */
export type MessageSnapshot = {
	/**
	 * The timestamp at which the original message was created.
	 */
	createdTimestamp: number;

	/**
	 * The date at which the original message was created.
	 */
	createdAt: Date;

	/**
	 * The timestamp at which the original message was edited.
	 */
	editedTimestamp: number | null;

	/**
	 * The date at which the original message was edited.
	 */
	editedAt: Date | null;

	/**
	 * The original message content.
	 */
	content: string;

	/**
	 * Users mentioned in the original message.
	 */
	mentions: User[];

	/**
	 * Role IDs mentioned in the original message.
	 */
	mentionRoleIds: Snowflake[];

	/**
	 * Attachments included in the original message.
	 */
	attachments: Attachment[];

	/**
	 * Embeds included in the original message.
	 */
	embeds: Embed[];

	/**
	 * The original message type.
	 */
	type: import("@discordjs/core").MessageType;

	/**
	 * The original message flags.
	 */
	flags: MessageFlagsBitField;

	/**
	 * Components included in the original message.
	 */
	components: MessageComponent[];

	/**
	 * Compact stickers attached to the original message.
	 */
	stickerItems: StickerItem[];

	/**
	 * Complete legacy sticker payloads attached to the original message.
	 */
	stickers: Sticker[];
};

/**
 * A partial channel supplied in interaction resolved data.
 */
export type ResolvedChannel = {
	/**
	 * The channel ID.
	 */
	id: Snowflake;

	/**
	 * The channel type.
	 */
	type: ChannelType;

	/**
	 * The channel name when Discord supplies it.
	 */
	name: string | null;

	/**
	 * The channel's permission overwrites for the invoking user.
	 */
	permissions: PermissionsBitField;

	/**
	 * The parent channel ID when Discord supplies it.
	 */
	parentId: Snowflake | null;

	/**
	 * Thread metadata when the resolved channel is a thread.
	 */
	threadMetadata: ThreadMetadata | null;
};

/**
 * Entities resolved for interaction data attached to a message.
 */
export type MessageResolvedData = {
	/**
	 * Users keyed by user ID.
	 */
	users: Map<Snowflake, User>;

	/**
	 * Guild members keyed by user ID.
	 */
	members: Map<Snowflake, Member>;

	/**
	 * Roles keyed by role ID.
	 */
	roles: Map<Snowflake, Role>;

	/**
	 * Partial channels keyed by channel ID.
	 */
	channels: Map<Snowflake, ResolvedChannel>;

	/**
	 * Messages keyed by message ID.
	 */
	messages: Map<Snowflake, Message>;

	/**
	 * Attachments keyed by attachment ID.
	 */
	attachments: Map<Snowflake, Attachment>;
};

/**
 * A thread started from a message.
 */
export type MessageThread = Channel;
