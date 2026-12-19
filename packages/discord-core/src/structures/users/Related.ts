import type {
	ConnectionService,
	ConnectionVisibility,
	NameplatePalette,
	Snowflake
} from "@discordjs/core";

/**
 * A profile nameplate collectible.
 */
export type UserNameplate = {
	/**
	 * The nameplate SKU.
	 */
	skuId: Snowflake;

	/**
	 * The nameplate asset path.
	 */
	asset: string;

	/**
	 * The nameplate label.
	 */
	label: string;

	/**
	 * The nameplate background palette.
	 */
	palette: NameplatePalette;
};

/**
 * Collectible profile items owned by a user.
 */
export type UserCollectibles = {
	/**
	 * The user's profile nameplate.
	 */
	nameplate: UserNameplate | null;
};

/**
 * The guild identity displayed on a user's profile.
 */
export type PrimaryGuild = {
	/**
	 * The primary guild ID.
	 */
	identityGuildId: Snowflake | null;

	/**
	 * Whether the user currently displays the guild identity.
	 */
	identityEnabled: boolean;

	/**
	 * The displayed guild tag.
	 */
	tag: string | null;

	/**
	 * The guild tag badge hash.
	 */
	badge: string | null;
};

/**
 * Minimal integration data included with an external connection.
 */
export type UserConnectionIntegration = {
	/**
	 * The integration ID when supplied.
	 */
	id: Snowflake | null;

	/**
	 * The integration name when supplied.
	 */
	name: string | null;

	/**
	 * The integration type when supplied.
	 */
	type: string | null;
};

/**
 * An external account connected to a Discord user.
 */
export type UserConnection = {
	/**
	 * The external account ID.
	 */
	id: string;

	/**
	 * The external account name.
	 */
	name: string;

	/**
	 * The connected service.
	 */
	type: ConnectionService;

	/**
	 * Whether Discord revoked the connection.
	 */
	revoked: boolean;

	/**
	 * Partial guild integrations associated with the connection.
	 */
	integrations: UserConnectionIntegration[];

	/**
	 * Whether the external account is verified.
	 */
	verified: boolean;

	/**
	 * Whether friend synchronization is enabled.
	 */
	friendSync: boolean;

	/**
	 * Whether Discord displays activities from this connection.
	 */
	showActivity: boolean;

	/**
	 * Whether the connection supports two-way voice linking.
	 */
	twoWayLink: boolean;

	/**
	 * Who may see the connection.
	 */
	visibility: ConnectionVisibility;
};

/**
 * Application role-connection data supplied by a user.
 */
export type ApplicationRoleConnection = {
	/**
	 * The connected platform's display name.
	 */
	platformName: string | null;

	/**
	 * The user's name on the connected platform.
	 */
	platformUsername: string | null;

	/**
	 * Role-connection metadata values keyed by application-defined names.
	 */
	metadata: Record<string, string | number>;
};
