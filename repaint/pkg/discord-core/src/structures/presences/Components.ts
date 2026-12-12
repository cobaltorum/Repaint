import type {
	ActivityPlatform,
	ActivityType,
	PresenceUpdateReceiveStatus,
	Snowflake,
	StatusDisplayType
} from "@discordjs/core";
import type { ActivityFlagsBitField } from "../bitfields/index.js";

/**
 * Per-platform statuses reported for a presence.
 */
export type PresenceClientStatus = {
	/**
	 * The status reported by the desktop client.
	 */
	desktop: PresenceUpdateReceiveStatus | null;

	/**
	 * The status reported by the mobile client.
	 */
	mobile: PresenceUpdateReceiveStatus | null;

	/**
	 * The status reported by the web client.
	 */
	web: PresenceUpdateReceiveStatus | null;

	/**
	 * The status reported by a virtual-reality client.
	 */
	vr: PresenceUpdateReceiveStatus | null;
};

/**
 * An emoji displayed by a custom presence activity.
 */
export type ActivityEmoji = {
	/**
	 * The custom emoji ID, or `null` for a Unicode emoji.
	 */
	id: Snowflake | null;

	/**
	 * The custom emoji name or Unicode character, when Discord supplies one.
	 */
	name: string | null;

	/**
	 * Whether the custom emoji is animated.
	 */
	animated: boolean;
};

/**
 * Image assets and links displayed by an activity.
 */
export type ActivityAssets = {
	/**
	 * The identifier of the activity's large image.
	 */
	largeImage: string | null;

	/**
	 * The hover text for the activity's large image.
	 */
	largeText: string | null;

	/**
	 * The URL opened by the activity's large image.
	 */
	largeURL: string | null;

	/**
	 * The identifier of the activity's small image.
	 */
	smallImage: string | null;

	/**
	 * The hover text for the activity's small image.
	 */
	smallText: string | null;

	/**
	 * The URL opened by the activity's small image.
	 */
	smallURL: string | null;

	/**
	 * The cover image used for activity invitations.
	 */
	inviteCoverImage: string | null;
};

/**
 * A linked button displayed by an activity.
 */
export type ActivityButton = {
	/**
	 * The text displayed on the button.
	 */
	label: string;

	/**
	 * The URL opened by the button.
	 */
	url: string;
};

/**
 * Party information attached to an activity.
 */
export type ActivityParty = {
	/**
	 * The party identifier.
	 */
	id: string | null;

	/**
	 * The current party size.
	 */
	currentSize: number | null;

	/**
	 * The maximum party size.
	 */
	maximumSize: number | null;
};

/**
 * Secrets used to join or observe an activity session.
 */
export type ActivitySecrets = {
	/**
	 * The secret used to join the activity.
	 */
	join: string | null;

	/**
	 * The secret used to spectate the activity.
	 */
	spectate: string | null;

	/**
	 * The secret identifying the activity match.
	 */
	match: string | null;
};

/**
 * Start and end times attached to an activity.
 */
export type ActivityTimestamps = {
	/**
	 * The time at which the activity started, in milliseconds.
	 */
	startTimestamp: number | null;

	/**
	 * The date at which the activity started.
	 */
	startAt: Date | null;

	/**
	 * The time at which the activity ends, in milliseconds.
	 */
	endTimestamp: number | null;

	/**
	 * The date at which the activity ends.
	 */
	endAt: Date | null;
};

/**
 * An activity displayed on a user's presence.
 */
export type Activity = {
	/**
	 * The activity identifier.
	 */
	id: string;

	/**
	 * The activity name.
	 */
	name: string;

	/**
	 * The activity type.
	 */
	type: ActivityType;

	/**
	 * The streaming URL, when the activity is a stream.
	 */
	url: string | null;

	/**
	 * The time at which Discord added the activity, in milliseconds.
	 */
	createdTimestamp: number;

	/**
	 * The date at which Discord added the activity.
	 */
	createdAt: Date;

	/**
	 * The activity's start and end times.
	 */
	timestamps: ActivityTimestamps | null;

	/**
	 * The identifier used to synchronize the activity.
	 */
	syncId: string | null;

	/**
	 * The platform on which the activity is running.
	 */
	platform: ActivityPlatform | string | null;

	/**
	 * The application associated with the activity.
	 */
	applicationId: Snowflake | null;

	/**
	 * The field Discord uses as the activity's status display.
	 */
	statusDisplayType: StatusDisplayType | null;

	/**
	 * The activity detail text.
	 */
	details: string | null;

	/**
	 * The URL associated with the detail text.
	 */
	detailsURL: string | null;

	/**
	 * The activity state or custom status text.
	 */
	state: string | null;

	/**
	 * The URL associated with the state text.
	 */
	stateURL: string | null;

	/**
	 * The emoji displayed by a custom status.
	 */
	emoji: ActivityEmoji | null;

	/**
	 * The activity session identifier.
	 */
	sessionId: string | null;

	/**
	 * The activity party information.
	 */
	party: ActivityParty | null;

	/**
	 * The activity's image assets.
	 */
	assets: ActivityAssets | null;

	/**
	 * Secrets used to join or spectate the activity.
	 */
	secrets: ActivitySecrets | null;

	/**
	 * Whether this is an instanced activity session.
	 */
	instance: boolean;

	/**
	 * The flags describing supported activity features.
	 */
	flags: ActivityFlagsBitField;

	/**
	 * The buttons Discord included with the activity.
	 */
	buttons: Array<string | ActivityButton>;
};
