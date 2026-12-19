import type {
	APIApplication,
	APIActivityInstance,
	APIActivityLocation,
	APIApplicationInstallParams,
	APIApplicationIntegrationTypeConfiguration,
	APIApplicationRoleConnectionMetadata,
	ApplicationIntegrationType
} from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import type Client from "../../Client.js";
import { ApplicationFlagsBitField, PermissionsBitField } from "../bitfields/index.js";
import { transformPartialGuild } from "../guilds/index.js";
import { transformTeam } from "../teams/index.js";
import type {
	Application,
	ActivityInstance,
	ActivityLocation,
	ApplicationInstallParams,
	ApplicationIntegrationTypeConfiguration,
	ApplicationRoleConnectionMetadata,
	PartialApplication
} from "./Structures.js";

/**
 * Transforms an embedded activity location.
 *
 * @param data The raw activity location.
 * @returns The normalized activity location.
 */
export function transformActivityLocation(data: APIActivityLocation): ActivityLocation {
	return {
		id: data.id,
		kind: data.kind,
		channelId: data.channel_id,
		guildId: data.guild_id ?? null
	};
}

/**
 * Transforms an embedded activity instance.
 *
 * @param data The raw activity instance.
 * @returns The normalized activity instance.
 */
export function transformActivityInstance(data: APIActivityInstance): ActivityInstance {
	return {
		applicationId: data.application_id,
		instanceId: data.instance_id,
		launchId: data.launch_id,
		location: transformActivityLocation(data.location),
		users: data.users
	};
}

/**
 * Transforms a Discord application.
 *
 * @param client The client that owns the application.
 * @param data The raw application.
 * @returns The normalized application.
 */
export function transformApplication(client: Client, data: APIApplication): Application {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);
	const integrationTypesConfig = new Map<
		ApplicationIntegrationType,
		ApplicationIntegrationTypeConfiguration
	>();

	for (const [key, configuration] of Object.entries(data.integration_types_config ?? {})) {
		if (!configuration) continue;
		integrationTypesConfig.set(
			Number(key) as ApplicationIntegrationType,
			transformApplicationIntegrationTypeConfiguration(configuration)
		);
	}

	return {
		id: data.id,
		name: data.name,
		icon: data.icon,
		description: data.description,
		rpcOrigins: data.rpc_origins ?? [],
		botPublic: data.bot_public,
		botRequireCodeGrant: data.bot_require_code_grant,
		bot: data.bot ? client.state.users.upsert(data.bot.id, data.bot) : null,
		termsOfServiceURL: data.terms_of_service_url ?? null,
		privacyPolicyURL: data.privacy_policy_url ?? null,
		owner: data.owner ? client.state.users.upsert(data.owner.id, data.owner) : null,
		verifyKey: data.verify_key,
		team: data.team ? transformTeam(client, data.team) : null,
		guildId: data.guild_id ?? null,
		guild: data.guild ? transformPartialGuild(data.guild) : null,
		primarySkuId: data.primary_sku_id ?? null,
		slug: data.slug ?? null,
		coverImage: data.cover_image ?? null,
		flags: new ApplicationFlagsBitField(data.flags ?? 0),
		approximateGuildCount: data.approximate_guild_count ?? null,
		approximateUserInstallCount: data.approximate_user_install_count ?? null,
		approximateUserAuthorizationCount: data.approximate_user_authorization_count ?? null,
		redirectURIs: data.redirect_uris ?? [],
		interactionsEndpointURL: data.interactions_endpoint_url ?? null,
		roleConnectionsVerificationURL: data.role_connections_verification_url ?? null,
		tags: data.tags?.flatMap(tag => (tag === undefined ? [] : [tag])) ?? [],
		installParams: data.install_params
			? transformApplicationInstallParams(data.install_params)
			: null,
		integrationTypesConfig,
		customInstallURL: data.custom_install_url ?? null,
		eventWebhooksURL: data.event_webhooks_url ?? null,
		eventWebhooksStatus: data.event_webhooks_status ?? null,
		eventWebhooksTypes: data.event_webhooks_types ?? [],
		createdTimestamp,
		createdAt: new Date(createdTimestamp)
	};
}

/**
 * Transforms application data where only the ID is guaranteed.
 *
 * @param client The client that owns the application.
 * @param data The raw partial application.
 * @returns The normalized fields Discord supplied.
 */
export function transformPartialApplication(
	client: Client,
	data: Pick<APIApplication, "id"> & Partial<Omit<APIApplication, "id">>
): PartialApplication {
	if (
		data.name !== undefined &&
		data.icon !== undefined &&
		data.description !== undefined &&
		data.bot_public !== undefined &&
		data.bot_require_code_grant !== undefined &&
		data.verify_key !== undefined
	) {
		return transformApplication(client, data as APIApplication);
	}

	const application: PartialApplication = { id: data.id };
	if (data.name !== undefined) application.name = data.name;
	if ("icon" in data) application.icon = data.icon ?? null;
	if (data.description !== undefined) application.description = data.description;
	if (data.flags !== undefined) {
		application.flags = new ApplicationFlagsBitField(data.flags);
	}
	if ("cover_image" in data) application.coverImage = data.cover_image ?? null;
	if ("slug" in data) application.slug = data.slug ?? null;
	return application;
}

/**
 * Transforms default application installation parameters.
 *
 * @param data The raw installation parameters.
 * @returns The normalized installation parameters.
 */
export function transformApplicationInstallParams(
	data: APIApplicationInstallParams
): ApplicationInstallParams {
	return {
		scopes: data.scopes,
		permissions: new PermissionsBitField(BigInt(data.permissions))
	};
}

/**
 * Transforms one integration-type configuration.
 *
 * @param data The raw integration configuration.
 * @returns The normalized integration configuration.
 */
export function transformApplicationIntegrationTypeConfiguration(
	data: APIApplicationIntegrationTypeConfiguration
): ApplicationIntegrationTypeConfiguration {
	return {
		oauth2InstallParams: data.oauth2_install_params
			? transformApplicationInstallParams(data.oauth2_install_params)
			: null
	};
}

/**
 * Transforms application role-connection metadata.
 *
 * @param data The raw role-connection metadata.
 * @returns The normalized role-connection metadata.
 */
export function transformApplicationRoleConnectionMetadata(
	data: APIApplicationRoleConnectionMetadata
): ApplicationRoleConnectionMetadata {
	return {
		type: data.type,
		key: data.key,
		name: data.name,
		nameLocalizations: data.name_localizations ?? null,
		description: data.description,
		descriptionLocalizations: data.description_localizations ?? null
	};
}
