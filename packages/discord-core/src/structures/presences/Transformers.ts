import {
	PresenceUpdateStatus,
	type GatewayActivity,
	type GatewayActivityAssets,
	type GatewayActivityButton,
	type GatewayActivityEmoji,
	type GatewayActivityParty,
	type GatewayActivitySecrets,
	type GatewayActivityTimestamps,
	type GatewayPresenceClientStatus,
	type GatewayPresenceUpdate
} from "@discordjs/core";
import type Client from "../../Client.js";
import { ActivityFlagsBitField } from "../bitfields/index.js";
import type {
	Activity,
	ActivityAssets,
	ActivityButton,
	ActivityEmoji,
	ActivityParty,
	ActivitySecrets,
	ActivityTimestamps,
	PresenceClientStatus
} from "./Components.js";
import type { Presence, PresenceJSON } from "./Presence.js";
import { userFromJSON, type UserJSON } from "../users/index.js";
import {
	createStructure,
	createStructureFromJSON,
	defineCompactProperty,
	defineLazyCompactProperty,
	defineStructureSerialization,
	parseStructureJSON
} from "../Utils.js";

/** Shared sparse fields for transformed presence structures. */
const PresencePrototype = {};

defineCompactProperty(PresencePrototype, "user", null as Presence["user"]);
defineCompactProperty(PresencePrototype, "status", PresenceUpdateStatus.Offline);
defineLazyCompactProperty(
	PresencePrototype,
	"activities",
	() => [] as Presence["activities"],
	value => value.length === 0
);
defineLazyCompactProperty(
	PresencePrototype,
	"clientStatus",
	() => ({ desktop: null, mobile: null, web: null, vr: null }),
	value =>
		value.desktop === null && value.mobile === null && value.web === null && value.vr === null
);
defineStructureSerialization<Presence>(PresencePrototype, [
	"guildId",
	"userId",
	"user",
	"status",
	"activities",
	"clientStatus"
]);

/**
 * Transforms a gateway presence into Client's normalized presence structure.
 *
 * @param client The client that owns the presence.
 * @param data The raw gateway presence.
 * @returns The normalized presence.
 */
export function transformPresence(client: Client, data: GatewayPresenceUpdate): Presence {
	return createStructure(PresencePrototype, client, {
		guildId: data.guild_id,
		userId: data.user.id,
		user: client.state.users.peek(data.user.id) ?? null,
		status: data.status ?? PresenceUpdateStatus.Offline,
		activities: (data.activities ?? []).map(transformActivity),
		clientStatus: transformPresenceClientStatus(data.client_status)
	} as Presence);
}

/**
 * Restores a presence previously produced by {@link Presence.toJSON}.
 *
 * @param client The client that will own the restored presence.
 * @param data The serialized presence data.
 * @returns The restored presence structure.
 */
export function presenceFromJSON(client: Client, data: PresenceJSON | string): Presence {
	return createStructureFromJSON<Presence>(
		PresencePrototype,
		client,
		parseStructureJSON(data),
		(field, value) => {
			switch (field) {
				case "user":
					return value === null ? null : userFromJSON(client, value as UserJSON);
				case "activities":
					return (value as PresenceJSON["activities"]).map(activity => ({
						...activity,
						createdAt: new Date(activity.createdAt),
						timestamps:
							activity.timestamps === null
								? null
								: {
										...activity.timestamps,
										startAt:
											activity.timestamps.startAt === null
												? null
												: new Date(activity.timestamps.startAt),
										endAt:
											activity.timestamps.endAt === null
												? null
												: new Date(activity.timestamps.endAt)
									},
						flags: new ActivityFlagsBitField(BigInt(activity.flags))
					}));
				default:
					return value;
			}
		}
	);
}

/**
 * Transforms a gateway activity into a normalized activity structure.
 *
 * @param data The raw gateway activity.
 * @returns The normalized activity.
 */
export function transformActivity(data: GatewayActivity): Activity {
	return {
		id: data.id,
		name: data.name ?? null,
		type: data.type,
		url: data.url ?? null,
		createdTimestamp: data.created_at,
		createdAt: new Date(data.created_at),
		timestamps: data.timestamps ? transformActivityTimestamps(data.timestamps) : null,
		syncId: data.sync_id ?? null,
		platform: data.platform ?? null,
		applicationId: data.application_id ?? null,
		statusDisplayType: data.status_display_type ?? null,
		details: data.details ?? null,
		detailsURL: data.details_url ?? null,
		state: data.state ?? null,
		stateURL: data.state_url ?? null,
		emoji: data.emoji ? transformActivityEmoji(data.emoji) : null,
		sessionId: data.session_id ?? null,
		party: data.party ? transformActivityParty(data.party) : null,
		assets: data.assets ? transformActivityAssets(data.assets) : null,
		secrets: data.secrets ? transformActivitySecrets(data.secrets) : null,
		instance: data.instance ?? false,
		flags: new ActivityFlagsBitField(data.flags ?? 0),
		buttons: (data.buttons ?? []).map(button =>
			typeof button === "string" ? button : transformActivityButton(button)
		)
	};
}

/**
 * Normalizes the per-platform statuses in a presence payload.
 *
 * @param data The raw client-status object, when Discord supplied one.
 * @returns Status fields for every supported platform.
 */
export function transformPresenceClientStatus(
	data?: GatewayPresenceClientStatus
): PresenceClientStatus {
	return {
		desktop: data?.desktop ?? null,
		mobile: data?.mobile ?? null,
		web: data?.web ?? null,
		vr: data?.vr ?? null
	};
}

/**
 * Transforms activity timestamps into timestamps and Date instances.
 *
 * @param data The raw activity timestamps.
 * @returns The normalized activity timestamps.
 */
export function transformActivityTimestamps(data: GatewayActivityTimestamps): ActivityTimestamps {
	return {
		startTimestamp: data.start ?? null,
		startAt: data.start === undefined ? null : new Date(data.start),
		endTimestamp: data.end ?? null,
		endAt: data.end === undefined ? null : new Date(data.end)
	};
}

/**
 * Transforms an activity emoji into its normalized representation.
 *
 * @param data The raw activity emoji.
 * @returns The normalized activity emoji.
 */
export function transformActivityEmoji(data: GatewayActivityEmoji): ActivityEmoji {
	return {
		id: data.id ?? null,
		name: data.name,
		animated: data.animated ?? false
	};
}

/**
 * Transforms activity party data into named size fields.
 *
 * @param data The raw activity party.
 * @returns The normalized activity party.
 */
export function transformActivityParty(data: GatewayActivityParty): ActivityParty {
	return {
		id: data.id ?? null,
		currentSize: data.size?.[0] ?? null,
		maximumSize: data.size?.[1] ?? null
	};
}

/**
 * Transforms activity assets into normalized nullable fields.
 *
 * @param data The raw activity assets.
 * @returns The normalized activity assets.
 */
export function transformActivityAssets(data: GatewayActivityAssets): ActivityAssets {
	return {
		largeImage: data.large_image ?? null,
		largeText: data.large_text ?? null,
		largeURL: data.large_url ?? null,
		smallImage: data.small_image ?? null,
		smallText: data.small_text ?? null,
		smallURL: data.small_url ?? null,
		inviteCoverImage: data.invite_cover_image ?? null
	};
}

/**
 * Transforms the secrets attached to an activity.
 *
 * @param data The raw activity secrets.
 * @returns The normalized activity secrets.
 */
export function transformActivitySecrets(data: GatewayActivitySecrets): ActivitySecrets {
	return {
		join: data.join ?? null,
		spectate: data.spectate ?? null,
		match: data.match ?? null
	};
}

/**
 * Transforms a linked activity button.
 *
 * @param data The raw activity button.
 * @returns The normalized activity button.
 */
export function transformActivityButton(data: GatewayActivityButton): ActivityButton {
	return {
		label: data.label,
		url: data.url
	};
}
