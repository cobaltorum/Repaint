import type {
	ApplicationIntegrationType,
	ApplicationRoleConnectionMetadataType,
	ApplicationWebhookEventStatus,
	ApplicationWebhookEventType,
	ActivityLocationKind,
	Locale,
	OAuth2Scopes,
	Snowflake
} from "@discordjs/core";
import type { ApplicationFlagsBitField, PermissionsBitField } from "../bitfields/index.js";
import type { PartialGuild } from "../guilds/index.js";
import type { Team } from "../teams/index.js";
import type { User } from "../users/index.js";

/**
 * The location in which an embedded activity instance is running.
 */
export type ActivityLocation = {
	/**
	 * The unique activity-location identifier.
	 */
	id: string;

	/**
	 * The kind of Discord channel containing the activity.
	 */
	kind: ActivityLocationKind;

	/**
	 * The channel containing the activity.
	 */
	channelId: Snowflake;

	/**
	 * The guild containing the activity, when it is guild based.
	 */
	guildId: Snowflake | null;
};

/**
 * A running instance of an embedded Discord activity.
 */
export type ActivityInstance = {
	/**
	 * The application that owns the activity.
	 */
	applicationId: Snowflake;

	/**
	 * The activity instance identifier.
	 */
	instanceId: string;

	/**
	 * The unique identifier for this launch.
	 */
	launchId: Snowflake;

	/**
	 * The location in which the activity is running.
	 */
	location: ActivityLocation;

	/**
	 * IDs of users currently connected to the activity.
	 */
	users: Snowflake[];
};

/**
 * Localized text keyed by Discord locale.
 */
export type LocalizationMap = Partial<Record<Locale, string | null>>;

/**
 * Default OAuth2 parameters used to install an application.
 */
export type ApplicationInstallParams = {
	/**
	 * OAuth2 scopes requested during installation.
	 */
	scopes: OAuth2Scopes[];

	/**
	 * Bot permissions requested during installation.
	 */
	permissions: PermissionsBitField;
};

/**
 * Installation settings for one application integration context.
 */
export type ApplicationIntegrationTypeConfiguration = {
	/**
	 * OAuth2 parameters used for this integration context.
	 */
	oauth2InstallParams: ApplicationInstallParams | null;
};

/**
 * Metadata used to compare an application role-connection value.
 */
export type ApplicationRoleConnectionMetadata = {
	/**
	 * The comparison performed against the metadata value.
	 */
	type: ApplicationRoleConnectionMetadataType;

	/**
	 * The dictionary key stored in role-connection metadata.
	 */
	key: string;

	/**
	 * The field's display name.
	 */
	name: string;

	/**
	 * Localized field names.
	 */
	nameLocalizations: LocalizationMap | null;

	/**
	 * The field's description.
	 */
	description: string;

	/**
	 * Localized field descriptions.
	 */
	descriptionLocalizations: LocalizationMap | null;
};

/**
 * A Discord application.
 */
export type Application = {
	/**
	 * The application ID.
	 */
	id: Snowflake;

	/**
	 * The application name.
	 */
	name: string;

	/**
	 * The application icon hash.
	 */
	icon: string | null;

	/**
	 * The application description.
	 */
	description: string;

	/**
	 * Allowed RPC origin URLs.
	 */
	rpcOrigins: string[];

	/**
	 * Whether anyone may install the application's bot.
	 */
	botPublic: boolean;

	/**
	 * Whether bot installation requires the OAuth2 code grant.
	 */
	botRequireCodeGrant: boolean;

	/**
	 * The bot user associated with the application.
	 */
	bot: User | null;

	/**
	 * The application's terms-of-service URL.
	 */
	termsOfServiceURL: string | null;

	/**
	 * The application's privacy-policy URL.
	 */
	privacyPolicyURL: string | null;

	/**
	 * The application owner.
	 */
	owner: User | null;

	/**
	 * The application's interaction verification key.
	 */
	verifyKey: string;

	/**
	 * The team that owns the application.
	 */
	team: Team | null;

	/**
	 * The guild associated with the application.
	 */
	guildId: Snowflake | null;

	/**
	 * Partial data for the associated guild.
	 */
	guild: PartialGuild | null;

	/**
	 * The application's primary SKU.
	 */
	primarySkuId: Snowflake | null;

	/**
	 * The application's store slug.
	 */
	slug: string | null;

	/**
	 * The application cover-image hash.
	 */
	coverImage: string | null;

	/**
	 * The application's public flags.
	 */
	flags: ApplicationFlagsBitField;

	/**
	 * The approximate number of guild installations.
	 */
	approximateGuildCount: number | null;

	/**
	 * The approximate number of user installations.
	 */
	approximateUserInstallCount: number | null;

	/**
	 * The approximate number of user authorizations.
	 */
	approximateUserAuthorizationCount: number | null;

	/**
	 * Registered OAuth2 redirect URIs.
	 */
	redirectURIs: string[];

	/**
	 * The interaction endpoint URL.
	 */
	interactionsEndpointURL: string | null;

	/**
	 * The role-connection verification URL.
	 */
	roleConnectionsVerificationURL: string | null;

	/**
	 * Tags describing the application.
	 */
	tags: string[];

	/**
	 * Default installation parameters.
	 */
	installParams: ApplicationInstallParams | null;

	/**
	 * Installation settings keyed by integration type.
	 */
	integrationTypesConfig: Map<
		ApplicationIntegrationType,
		ApplicationIntegrationTypeConfiguration
	>;

	/**
	 * A custom application installation URL.
	 */
	customInstallURL: string | null;

	/**
	 * The event-webhook endpoint URL.
	 */
	eventWebhooksURL: string | null;

	/**
	 * The application's event-webhook status.
	 */
	eventWebhooksStatus: ApplicationWebhookEventStatus | null;

	/**
	 * Event types delivered to the application webhook.
	 */
	eventWebhooksTypes: ApplicationWebhookEventType[];

	/**
	 * The timestamp encoded in the application ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the application ID.
	 */
	createdAt: Date;
};

/**
 * Application data where only the ID is guaranteed.
 */
export type PartialApplication = Partial<Omit<Application, "id">> & {
	/**
	 * The application ID.
	 */
	id: Snowflake;
};
