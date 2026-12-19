import type { Snowflake } from "@discordjs/core";
import type { Member } from "../guilds/index.js";
import type { Message } from "../messages/index.js";
import type { User } from "../users/index.js";
import type { InteractionResolvedData } from "./Interactions.js";
import type { RequiredIf } from "./CommandInteractionOptionResolver.js";

/**
 * Resolves the target of a user or message context-menu command.
 */
export class ContextMenuInteractionOptionResolver {
	/**
	 * The context-menu target ID.
	 *
	 * @internal
	 */
	private readonly targetId: Snowflake;

	/**
	 * Entities resolved from the interaction payload.
	 *
	 * @internal
	 */
	private readonly resolved: InteractionResolvedData;

	/**
	 * Creates a context-menu target resolver.
	 *
	 * @param targetId The target user or message ID.
	 * @param resolved Entities included with the interaction.
	 */
	public constructor(targetId: Snowflake, resolved: InteractionResolvedData) {
		this.targetId = targetId;
		this.resolved = resolved;
	}

	/**
	 * Gets the target of a user context-menu command.
	 *
	 * @returns The target user.
	 */
	public getTargetUser(): User {
		const user = this.resolved.users.get(this.targetId);
		if (!user) {
			throw new Error("The context-menu target is not a user.");
		}

		return user;
	}

	/**
	 * Gets the guild member for a user context-menu target.
	 *
	 * @param required Whether to throw when member data is absent.
	 * @returns The target guild member.
	 */
	public getTargetMember<Required extends boolean = false>(
		required?: Required
	): RequiredIf<Required, Member>;
	public getTargetMember(required = false): Member | null {
		const member = this.resolved.members.get(this.targetId) ?? null;
		if (!member && required) {
			throw new Error("Member data is not present for the target user.");
		}

		return member;
	}

	/**
	 * Gets the target of a message context-menu command.
	 *
	 * @returns The target message.
	 */
	public getTargetMessage(): Message {
		const message = this.resolved.messages.get(this.targetId);
		if (!message) {
			throw new Error("The context-menu target is not a message.");
		}

		return message;
	}
}
