import type {
	APIChannelMention,
	APIMessageActivity,
	APIMessageCall,
	APIMessageReference,
	APIMessageRoleSubscriptionData,
	APIMessageSharedClientTheme,
	BaseThemeType,
	ChannelType,
	MessageActivityType,
	MessageReferenceType,
	Snowflake
} from "@discordjs/core";

/**
 * A partial emoji attached to message data.
 */
export type MessageEmoji = {
	/**
	 * The custom emoji ID.
	 */
	id: Snowflake | null;

	/**
	 * The custom or Unicode emoji name.
	 */
	name: string | null;

	/**
	 * Whether the custom emoji is animated.
	 */
	animated: boolean;
};

/**
 * A channel mentioned in a message.
 */
export type ChannelMention = {
	/**
	 * The channel ID.
	 */
	id: Snowflake;

	/**
	 * The guild containing the channel.
	 */
	guildId: Snowflake;

	/**
	 * The channel type.
	 */
	type: ChannelType;

	/**
	 * The channel name.
	 */
	name: string;
};

/**
 * A reference from one message to another.
 */
export type MessageReference = {
	/**
	 * The kind of message reference.
	 */
	type: MessageReferenceType;

	/**
	 * The referenced message ID.
	 */
	messageId: Snowflake | null;

	/**
	 * The channel containing the referenced message.
	 */
	channelId: Snowflake;

	/**
	 * The guild containing the referenced message.
	 */
	guildId: Snowflake | null;
};

/**
 * Rich Presence activity attached to a message.
 */
export type MessageActivity = {
	/**
	 * The activity type.
	 */
	type: MessageActivityType;

	/**
	 * The Rich Presence party ID.
	 */
	partyId: string | null;
};

/**
 * Normal and super-reaction counts.
 */
export type ReactionCountDetails = {
	/**
	 * The number of normal reactions.
	 */
	normal: number;

	/**
	 * The number of super reactions.
	 */
	burst: number;
};

/**
 * A reaction attached to a message.
 */
export type Reaction = {
	/**
	 * The total number of reactions.
	 */
	count: number;

	/**
	 * Counts grouped by reaction type.
	 */
	countDetails: ReactionCountDetails;

	/**
	 * Whether the current user added a normal reaction.
	 */
	me: boolean;

	/**
	 * Whether the current user added a super reaction.
	 */
	meBurst: boolean;

	/**
	 * The emoji used for the reaction.
	 */
	emoji: MessageEmoji;

	/**
	 * Integer colors used for the super-reaction animation.
	 */
	burstColors: number[];
};

/**
 * Data associated with a role subscription message.
 */
export type RoleSubscriptionData = {
	/**
	 * The ID of the purchased subscription listing.
	 */
	roleSubscriptionListingId: Snowflake;

	/**
	 * The name of the purchased tier.
	 */
	tierName: string;

	/**
	 * The number of months included in the subscription.
	 */
	totalMonthsSubscribed: number;

	/**
	 * Whether the notification represents a renewal.
	 */
	isRenewal: boolean;
};

/**
 * Call data attached to a message.
 */
export type MessageCall = {
	/**
	 * Users who participated in the call.
	 */
	participantIds: Snowflake[];

	/**
	 * The timestamp at which the call ended.
	 */
	endedTimestamp: number | null;

	/**
	 * The date at which the call ended.
	 */
	endedAt: Date | null;
};

/**
 * A custom client theme shared through a message.
 */
export type SharedClientTheme = {
	/**
	 * The integer colors used by the theme gradient.
	 */
	colors: number[];

	/**
	 * The angle of the theme gradient.
	 */
	gradientAngle: number;

	/**
	 * The intensity with which the theme colors mix into the base theme.
	 */
	baseMix: number;

	/**
	 * The base theme beneath the custom colors.
	 */
	baseTheme: BaseThemeType | null;
};

/**
 * Raw channel mention data accepted by the transformer.
 */
export type ChannelMentionPayload = APIChannelMention;

/**
 * Raw message reference data accepted by the transformer.
 */
export type MessageReferencePayload = APIMessageReference;

/**
 * Raw message activity data accepted by the transformer.
 */
export type MessageActivityPayload = APIMessageActivity;

/**
 * Raw role subscription data accepted by the transformer.
 */
export type RoleSubscriptionDataPayload = APIMessageRoleSubscriptionData;

/**
 * Raw message call data accepted by the transformer.
 */
export type MessageCallPayload = APIMessageCall;

/**
 * Raw shared client theme data accepted by the transformer.
 */
export type SharedClientThemePayload = APIMessageSharedClientTheme;
