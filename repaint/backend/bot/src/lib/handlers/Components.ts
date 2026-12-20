import {
	GuildInteractionContext,
	MessageComponentInteraction,
	ModalSubmitInteraction
} from "@repaint/discord-core";
import { Collection } from "@discordjs/collection";
import { MessageFlags } from "@discordjs/core";
import { client, log } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import {
	CommandExecutionResult,
	CommandResponse,
	loadHandlers,
	sendFollowUp
} from "@handlers/Commands.js";
import { captureError } from "@lib/Utils.js";
import { ConfigManager } from "@config/ConfigManager.js";

/**
 * A guild component interaction handled by Repaint.
 */
export type ComponentInteraction = (MessageComponentInteraction | ModalSubmitInteraction) &
	GuildInteractionContext;

/**
 * Matches component custom IDs that begin with a fixed value.
 */
export interface ComponentStartsWithMatcher {
	/**
	 * The prefix required at the beginning of the custom ID.
	 */
	readonly startsWith: string;
}

/**
 * Matches component custom IDs that end with a fixed value.
 */
export interface ComponentEndsWithMatcher {
	/**
	 * The suffix required at the end of the custom ID.
	 */
	readonly endsWith: string;
}

/**
 * Matches component custom IDs containing a fixed value.
 */
export interface ComponentIncludesMatcher {
	/**
	 * The value required anywhere within the custom ID.
	 */
	readonly includes: string;
}

/**
 * Matches component custom IDs accepted by a regular expression.
 */
export interface ComponentRegExpMatcher {
	/**
	 * The regular expression used to test the custom ID.
	 */
	readonly matches: RegExp;
}

/**
 * A fixed or pattern-based component custom ID.
 */
export type ComponentCustomID =
	| string
	| ComponentStartsWithMatcher
	| ComponentEndsWithMatcher
	| ComponentIncludesMatcher
	| ComponentRegExpMatcher;

/**
 * A rendered component response, returned synchronously or asynchronously.
 */
export type ComponentExecutionResult = CommandExecutionResult;

export abstract class Component {
	/**
	 * The client that owns this component handler.
	 */
	public readonly client = client;

	/**
	 * The fixed custom ID or pattern handled by this component.
	 */
	public readonly customId: ComponentCustomID;

	/**
	 * Constructs a new Component instance.
	 *
	 * @param customId The fixed custom ID or pattern handled by this component.
	 * @returns A new Component instance.
	 */
	public constructor(customId: ComponentCustomID) {
		this.customId = customId;
	}

	/**
	 * Executes the component handler.
	 *
	 * @param interaction The guild interaction that invoked the component.
	 * @param config The configuration for the interaction's guild.
	 * @returns The component's execution result.
	 */
	public abstract execute(
		interaction: ComponentInteraction,
		config: GuildConfig
	): ComponentExecutionResult;
}

export class ComponentManager {
	/**
	 * The loaded components, keyed by their custom ID or matcher.
	 */
	public static readonly cache: Collection<ComponentCustomID, Component> = new Collection();

	/**
	 * Loads the component handlers used by interactions and modals.
	 */
	public static async load(): Promise<void> {
		const directory = new URL("../../components/", import.meta.url);

		log.info("Loading components...");
		const components = await loadHandlers(directory, Component);

		this.cache.clear();
		for (const component of components) {
			this.cache.set(component.customId, component);
			log.info(
				{ customId: this._stringifyCustomId(component.customId) },
				"Loaded component."
			);
		}

		log.info({ count: this.cache.size }, "Successfully loaded components.");
	}

	/**
	 * Finds a component handler matching a custom ID.
	 *
	 * @param customId The custom ID received from Discord.
	 * @returns The matching component, or undefined when none is registered.
	 */
	public static get(customId: string): Component | undefined {
		return this.cache.find(component => this._matches(component.customId, customId));
	}

	/**
	 * Executes the component matching an interaction.
	 *
	 * @param interaction The guild component or modal interaction to handle.
	 * @returns The component's execution result or the response to an unknown component.
	 */
	public static async handleInteraction(interaction: ComponentInteraction): Promise<unknown> {
		const component = this.get(interaction.customId);

		if (!component) {
			const error = new Error("Received an unknown component interaction.", {
				cause: `Component "${interaction.customId}" does not exist in the component manager cache.`
			});

			const sentryId = captureError(error, "Received an unknown component interaction.", {
				user: {
					id: interaction.user.id,
					username: interaction.user.username
				},
				manager: "components",
				guildId: interaction.guildId,
				customId: interaction.customId,
				interactionId: interaction.id,
				interactionType: interaction.type
			});

			const content = `An error occurred while executing this component. Please include this ID when reporting the bug: \`${sentryId}\`.`;

			return interaction.deferred || interaction.replied
				? client.createInteractionFollowUp(interaction, {
						content,
						flags: MessageFlags.Ephemeral
					})
				: client.createInteractionReply(interaction, {
						content,
						flags: MessageFlags.Ephemeral
					});
		}

		const config = await ConfigManager.getGuildConfig(interaction.guildId);
		let response: CommandResponse | null;

		try {
			response = await component.execute(interaction, config);
		} catch (error) {
			const sentryId = captureError(
				error,
				"An error occurred while executing a component.",
				{
					user: {
						id: interaction.user.id,
						username: interaction.user.username
					},
					manager: "components",
					guildId: interaction.guildId,
					customId: interaction.customId,
					interactionId: interaction.id,
					interactionType: interaction.type
				}
			);

			response = {
				status: "ready",
				type: "error",
				body: {
					content: sentryId.startsWith("bot:")
						? `Discord could not complete this action. Server staff can check Error Log in the dashboard for the cause and suggested fix. Reference: \`${sentryId.slice(4)}\`.`
						: `An error occurred while executing this component. Please include this ID when reporting the bug: \`${sentryId}\`.`,
					allowed_mentions: { parse: [] }
				}
			};
		}

		if (response === null) return null;

		if (response.status !== "ready") {
			if (interaction.deferred || interaction.replied)
				await client
					.deleteInteractionReply(interaction.applicationId, interaction.token)
					.catch(() => null);

			return response;
		}

		if (interaction.deferred || interaction.replied) {
			await client.editInteractionReply(interaction, response.body);
		} else {
			await client.createInteractionReply(interaction, {
				...response.body,
				flags: Number(response.body.flags ?? 0) | MessageFlags.Ephemeral
			});
		}

		void sendFollowUp(response, config, body =>
			client.createInteractionFollowUp(interaction, {
				...body,
				flags: Number(body.flags ?? 0) | MessageFlags.Ephemeral
			})
		);

		if (response.type === "error" && config.errorDeleteAfterMs !== null)
			setTimeout(async () => {
				await client
					.deleteInteractionReply(interaction.applicationId, interaction.token)
					.catch(() => null);
			}, config.errorDeleteAfterMs).unref();

		return response;
	}

	/**
	 * Checks whether a configured matcher accepts a custom ID.
	 *
	 * @param matcher The fixed custom ID or matcher to evaluate.
	 * @param customId The custom ID received from Discord.
	 * @returns Whether the matcher accepts the custom ID.
	 */
	private static _matches(matcher: ComponentCustomID, customId: string): boolean {
		if (typeof matcher === "string") return matcher === customId;

		if ("matches" in matcher) {
			matcher.matches.lastIndex = 0;
			return matcher.matches.test(customId);
		}

		if ("startsWith" in matcher) return customId.startsWith(matcher.startsWith);
		if ("endsWith" in matcher) return customId.endsWith(matcher.endsWith);

		return customId.includes(matcher.includes);
	}

	/**
	 * Formats a component matcher for structured logs.
	 *
	 * @param customId The matcher to format.
	 * @returns A stable human-readable representation of the matcher.
	 */
	private static _stringifyCustomId(customId: ComponentCustomID): string {
		if (typeof customId === "string") return customId;
		if ("matches" in customId) return `matches(${customId.matches.toString()})`;
		if ("startsWith" in customId) return `startsWith(${customId.startsWith})`;
		if ("endsWith" in customId) return `endsWith(${customId.endsWith})`;

		return `includes(${customId.includes})`;
	}
}
