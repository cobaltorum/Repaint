import type { Guild, GuildDashboard, GuildDestination, GuildWebhook } from "@repaint/rules";

/** An ID that a variable stands in for, such as `${channel_id}`. */
const VARIABLE = /^\$\{[a-z0-9_]+\}$/;

interface SingleDestination {
	webhook: GuildWebhook | null;
}

/**
 * Lists everything in the settings that posts to a channel. The order is always the same, so two
 * configurations' lists can be compared by position.
 */
export function getWebhookDestinations(config: Guild): (SingleDestination | GuildDestination)[] {
	return [
		config.message_reports,
		config.ban_requests,
		config.detection.alerts,
		config.detection.risk_analysis.peaks,
		config.infractions.media_evidence,
		...Object.values(config.logging)
	];
}

/** The channels a destination posts to. */
export function webhooksOf(
	destination: SingleDestination | GuildDestination
): readonly GuildWebhook[] {
	if ("webhooks" in destination) return destination.webhooks;
	return destination.webhook ? [destination.webhook] : [];
}

/** Keeps people who can't manage dashboard access from changing it. */
export function assertDashboardGrants(data: {
	readonly canManageAccess: boolean;
	readonly current: GuildDashboard;
	readonly next: GuildDashboard;
}): void {
	if (!data.canManageAccess && JSON.stringify(data.current) !== JSON.stringify(data.next))
		throw new Error("Only the server owner and administrators can change dashboard access.");
}

/**
 * Replaces delivery secrets with a valid placeholder while retaining channel selections.
 *
 * @param data The bot-owned configuration.
 * @returns A browser-safe configuration copy.
 */
export function redactDelivery(data: Guild): Guild {
	const config = structuredClone(data);

	for (const webhook of getWebhookDestinations(config).flatMap(webhooksOf))
		webhook.url = `https://dashboard.invalid/delivery/${webhook.channel_id}`;

	return config;
}

/**
 * Bounds JSON structure before recursive schema or compiler processing.
 *
 * @param value The serialized user draft.
 * @returns The parsed JSON value.
 */
export function parseBoundedJson(value: string): unknown {
	let depth = 0;
	let count = 0;
	let quoted = false;
	let escaped = false;
	for (const character of value) {
		if (quoted) {
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') quoted = false;
		} else if (character === '"') quoted = true;
		else if (character === "{" || character === "[") {
			if (++depth > 32 || ++count > 10000)
				throw new Error("The JSON document is too deeply nested or complex.");
		} else if (character === "}" || character === "]") depth--;
	}
	return JSON.parse(value);
}

/**
 * A setting that names one of a server's channels or roles.
 */
interface EntityReference {
	/**
	 * Whether it names a channel or a role.
	 */
	readonly kind: "channel" | "role";

	/**
	 * The ID it names, as saved.
	 */
	readonly id: unknown;

	/**
	 * Where the setting is.
	 */
	readonly path: readonly string[];
}

/**
 * Finds every setting that names a channel or role, without reading message-template text as IDs.
 *
 * @param value The configuration, or part of it.
 * @param path The location being searched.
 * @returns The references found.
 */
function findReferences(value: unknown, path: readonly string[] = []): EntityReference[] {
	if (!value || typeof value !== "object") return [];
	if (Array.isArray(value))
		return value.flatMap((entry, index) => findReferences(entry, [...path, String(index)]));

	return Object.entries(value).flatMap(([key, entry]): EntityReference[] => {
		if (key === "template" || path[0] === "responses") return [];

		const isChannel =
			key === "channel_id" ||
			key === "include_channels" ||
			key === "exclude_channels" ||
			key === "ignored_channels";
		const isRole =
			key === "role_id" ||
			((path[0] === "dashboard" || (path[0] === "infractions" && path[1] === "actions")) &&
				key === "roles") ||
			(key.endsWith("_roles") && Array.isArray(entry));

		if (!isChannel && !isRole) return findReferences(entry, [...path, key]);

		const kind = isChannel ? "channel" : "role";
		return (Array.isArray(entry) ? entry : [entry]).map(id => ({
			kind,
			id,
			path: [...path, key]
		}));
	});
}

/**
 * Validates configured entity references. Variable references such as `${message_channel_id}`
 * resolve when the action runs, so they are left to the configuration schema, which checks that
 * the variable exists in its context.
 *
 * A channel or role the saved settings already name passes even when it's gone, so deleting one
 * doesn't block every other change; it simply matches nothing until it's taken out. One being
 * added has to exist.
 *
 * @param value The configuration being saved.
 * @param channels The current guild channel identifiers.
 * @param roles The current guild role identifiers.
 * @param saved The configuration as it's saved now.
 * @throws Error naming the first setting that names something the server doesn't have.
 */
export function validateReferences(
	value: unknown,
	channels: ReadonlySet<string>,
	roles: ReadonlySet<string>,
	saved: unknown
): void {
	const kept = new Set(
		findReferences(saved).map(reference => `${reference.kind} ${String(reference.id)}`)
	);

	for (const { kind, id, path } of findReferences(value)) {
		const isVariable = typeof id === "string" && VARIABLE.test(id);
		if (id == null || id === "here" || id === "everyone" || isVariable) continue;

		const exists = typeof id === "string" && (kind === "channel" ? channels : roles).has(id);
		if (exists || kept.has(`${kind} ${String(id)}`)) continue;

		throw new Error(`${path.join(".")}: select an available entity from this server.`);
	}
}
