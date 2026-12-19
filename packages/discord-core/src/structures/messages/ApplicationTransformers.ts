import type { APIApplication } from "@discordjs/core";

import type Client from "../../Client.js";
import { ApplicationFlagsBitField } from "../bitfields/index.js";
import { parseStructureJSON } from "../Utils.js";
import { userFromJSON } from "../users/index.js";
import type { MessageApplication, MessageApplicationJSON } from "./Related.js";

/**
 * Transforms useful fields from application data attached to a message.
 *
 * @param client The client that owns the transformed application.
 * @param data The raw complete or partial application data.
 * @returns The transformed message application.
 */
export function transformMessageApplication(
	client: Client,
	data: Partial<APIApplication>
): MessageApplication {
	return {
		id: data.id ?? null,
		name: data.name ?? null,
		description: data.description ?? null,
		icon: data.icon ?? null,
		coverImage: data.cover_image ?? null,
		slug: data.slug ?? null,
		flags: data.flags === undefined ? null : new ApplicationFlagsBitField(data.flags),
		bot: data.bot ? client.state.users.upsert(data.bot.id, data.bot) : null,
		owner: data.owner ? client.state.users.upsert(data.owner.id, data.owner) : null,
		botPublic: data.bot_public ?? null,
		botRequireCodeGrant: data.bot_require_code_grant ?? null,
		rpcOrigins: data.rpc_origins ?? [],
		tags: data.tags?.filter((tag): tag is string => tag !== undefined) ?? []
	};
}

/**
 * Restores a message application previously serialized as JSON.
 *
 * @param client The client that owns nested users.
 * @param data The parsed or stringified application data.
 * @returns The restored message application.
 */
export function messageApplicationFromJSON(
	client: Client,
	data: MessageApplicationJSON | string
): MessageApplication {
	const application = parseStructureJSON(data);

	return {
		...application,
		flags:
			application.flags === null
				? null
				: new ApplicationFlagsBitField(BigInt(application.flags)),
		bot: application.bot === null ? null : userFromJSON(client, application.bot),
		owner: application.owner === null ? null : userFromJSON(client, application.owner)
	};
}
