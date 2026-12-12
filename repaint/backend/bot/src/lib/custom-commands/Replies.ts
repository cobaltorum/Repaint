import { MessageFlags, Snowflake } from "@discordjs/core";
import { ResponseBody, ResponseRenderResult, ResponseType } from "@repaint/responses";
import { BaseInteraction, ChatInputCommandInteraction, GuildMessage } from "@repaint/discord-core";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";

/**
 * Sends a custom command's replies to the member who ran it.
 */
export interface CommandReplier {
	/**
	 * Sends one reply.
	 *
	 * @param body The rendered message.
	 * @param options Whether only the member sees it (null follows the command), and whether it
	 *   reports an error, which decides when it is deleted.
	 * @returns The sent message's ID.
	 */
	send(
		body: ResponseBody,
		options: { ephemeral: boolean | null; type: ResponseType }
	): Promise<Snowflake>;

	/**
	 * Completes the invocation once the run ends. Slash commands must answer Discord even when
	 * the command sent nothing.
	 *
	 * @param renderDone Renders the reply for a run that sent nothing; an empty result removes
	 *   the pending reply instead.
	 */
	finish(renderDone: () => ResponseRenderResult): Promise<void>;

	/**
	 * Replaces the message whose button was pressed, when there is one.
	 *
	 * @param body The new message.
	 * @returns The message's ID.
	 */
	editSource?(body: ResponseBody): Promise<Snowflake>;

	/**
	 * The interaction whose token can edit the replies, including private ones, for 15 minutes;
	 * null when replies are plain channel messages.
	 */
	readonly webhook: { readonly applicationId: Snowflake; readonly token: string } | null;
}

/**
 * Replies to a slash command, which the command manager has already deferred.
 */
export class InteractionReplier implements CommandReplier {
	/**
	 * The interaction being answered.
	 */
	private readonly _interaction: ChatInputCommandInteraction<"guild">;

	/**
	 * The configuration deciding visibility and deletion.
	 */
	private readonly _config: GuildConfig;

	/**
	 * The command's name.
	 */
	private readonly _commandName: string;

	/**
	 * Whether the deferred response is only visible to the member.
	 */
	private readonly _isDeferredEphemeral: boolean;

	/**
	 * Whether the deferred response has been used or removed.
	 */
	private _isOriginalUsed = false;

	/**
	 * Creates a replier for one interaction.
	 *
	 * @param data The interaction, the configuration, and the command name.
	 */
	public constructor(data: {
		interaction: ChatInputCommandInteraction<"guild">;
		config: GuildConfig;
		commandName: string;
	}) {
		this._interaction = data.interaction;
		this._config = data.config;
		this._commandName = data.commandName;
		this._isDeferredEphemeral = data.config.isEphemeral(data.commandName);
		this.webhook = {
			applicationId: data.interaction.applicationId,
			token: data.interaction.token
		};
	}

	/**
	 * The interaction's token, which can edit its replies for 15 minutes.
	 */
	public readonly webhook: { readonly applicationId: Snowflake; readonly token: string };

	/**
	 * Sends a reply, using the deferred response first when its visibility matches.
	 */
	public async send(
		body: ResponseBody,
		options: { ephemeral: boolean | null; type: ResponseType }
	): Promise<Snowflake> {
		const isEphemeral = options.ephemeral ?? this._isDeferredEphemeral;
		const { applicationId, token } = this._interaction;
		let messageId: Snowflake;

		if (!this._isOriginalUsed && isEphemeral === this._isDeferredEphemeral) {
			this._isOriginalUsed = true;
			messageId = (await client.editInteractionReply(this._interaction, body)).id;
		} else {
			if (!this._isOriginalUsed) {
				// The deferred response can't change visibility, so it makes way for a follow-up.
				this._isOriginalUsed = true;
				await client.deleteInteractionReply(applicationId, token).catch(() => null);
			}

			const flags = isEphemeral
				? Number(body.flags ?? 0) | MessageFlags.Ephemeral
				: body.flags;
			messageId = (
				await client.createInteractionFollowUp(this._interaction, { ...body, flags })
			).id;
		}

		const ttl = this._config.responseDeleteAfterMs(this._commandName, options.type);
		if (ttl !== null)
			setTimeout(() => {
				void client
					.deleteInteractionReply(applicationId, token, messageId)
					.catch(() => null);
			}, ttl).unref();

		return messageId;
	}

	/**
	 * Answers the deferred response when the command sent no reply.
	 */
	public async finish(renderDone: () => ResponseRenderResult): Promise<void> {
		if (this._isOriginalUsed) return;

		this._isOriginalUsed = true;
		const done = renderDone();

		if (done.status === "ready") {
			await client.editInteractionReply(this._interaction, done.body);
			return;
		}

		const { applicationId, token } = this._interaction;
		await client.deleteInteractionReply(applicationId, token).catch(() => null);
	}
}

/**
 * Replies to a message command in its channel.
 */
export class MessageReplier implements CommandReplier {
	/**
	 * The message that ran the command.
	 */
	private readonly _message: GuildMessage;

	/**
	 * The configuration deciding deletion.
	 */
	private readonly _config: GuildConfig;

	/**
	 * The command's name.
	 */
	private readonly _commandName: string;

	/**
	 * Whether replies reference the invoking message, which is kept.
	 */
	private readonly _isReferenced: boolean;

	/**
	 * Creates a replier for one message.
	 *
	 * @param data The message, the configuration, and the command name.
	 */
	public constructor(data: { message: GuildMessage; config: GuildConfig; commandName: string }) {
		this._message = data.message;
		this._config = data.config;
		this._commandName = data.commandName;
		this._isReferenced = data.config.inputDeleteAfterMs(data.commandName) === null;
	}

	/**
	 * Message replies are channel messages, edited without a token.
	 */
	public readonly webhook = null;

	/**
	 * Sends a reply in the channel. Message replies are always visible.
	 */
	public async send(body: ResponseBody, options: { type: ResponseType }): Promise<Snowflake> {
		const output = await client.createChannelMessage(this._message.channelId, {
			...body,
			...(this._isReferenced
				? {
						message_reference: {
							message_id: this._message.id,
							fail_if_not_exists: false
						}
					}
				: {})
		});

		const ttl = this._config.responseDeleteAfterMs(this._commandName, options.type);
		if (ttl !== null)
			setTimeout(() => {
				void client.deleteChannelMessage(output.channelId, output.id).catch(() => null);
			}, ttl).unref();

		return output.id;
	}

	/**
	 * Message commands need no final answer.
	 */
	public finish(): Promise<void> {
		return Promise.resolve();
	}
}

/**
 * Replies after a prompt's button or form, which Repaint already answered by updating the prompt.
 */
export class FollowUpReplier implements CommandReplier {
	/**
	 * The button or form interaction.
	 */
	private readonly _interaction: BaseInteraction;

	/**
	 * The configuration deciding visibility and deletion.
	 */
	private readonly _config: GuildConfig;

	/**
	 * The command's name.
	 */
	private readonly _commandName: string;

	/**
	 * Creates a replier for one button or form interaction.
	 *
	 * @param data The interaction, the configuration, and the command name.
	 */
	public constructor(data: {
		interaction: BaseInteraction;
		config: GuildConfig;
		commandName: string;
	}) {
		this._interaction = data.interaction;
		this._config = data.config;
		this._commandName = data.commandName;
		this.webhook = {
			applicationId: data.interaction.applicationId,
			token: data.interaction.token
		};
	}

	/**
	 * The interaction's token, which can edit its follow-ups for 15 minutes.
	 */
	public readonly webhook: { readonly applicationId: Snowflake; readonly token: string };

	/**
	 * Sends a follow-up to the interaction.
	 */
	public async send(
		body: ResponseBody,
		options: { ephemeral: boolean | null; type: ResponseType }
	): Promise<Snowflake> {
		const isEphemeral = options.ephemeral ?? this._config.isEphemeral(this._commandName);
		const flags = isEphemeral ? Number(body.flags ?? 0) | MessageFlags.Ephemeral : body.flags;
		const message = await client.createInteractionFollowUp(this._interaction, {
			...body,
			flags
		});
		const { applicationId, token } = this._interaction;

		const ttl = this._config.responseDeleteAfterMs(this._commandName, options.type);
		if (ttl !== null)
			setTimeout(() => {
				void client
					.deleteInteractionReply(applicationId, token, message.id)
					.catch(() => null);
			}, ttl).unref();

		return message.id;
	}

	/**
	 * The interaction was answered when the prompt was updated.
	 */
	public finish(): Promise<void> {
		return Promise.resolve();
	}

	/**
	 * Replaces the message whose button was pressed.
	 */
	public async editSource(body: ResponseBody): Promise<Snowflake> {
		const message = await client.editInteractionReply(
			this._interaction,
			body as never,
			"@original"
		);
		return message.id;
	}
}

/**
 * Sends scheduled steps' replies to the channel the command ran in.
 */
export class ChannelReplier implements CommandReplier {
	/**
	 * The channel replies go to.
	 */
	private readonly _channelId: Snowflake;

	/**
	 * The configuration deciding deletion.
	 */
	private readonly _config: GuildConfig;

	/**
	 * The command's name.
	 */
	private readonly _commandName: string;

	/**
	 * Creates a replier for one channel.
	 *
	 * @param data The channel, the configuration, and the command name.
	 */
	public constructor(data: { channelId: Snowflake; config: GuildConfig; commandName: string }) {
		this._channelId = data.channelId;
		this._config = data.config;
		this._commandName = data.commandName;
	}

	/**
	 * Channel replies are edited without a token.
	 */
	public readonly webhook = null;

	/**
	 * Sends a message in the channel. Channel messages are always visible.
	 */
	public async send(body: ResponseBody, options: { type: ResponseType }): Promise<Snowflake> {
		const output = await client.createChannelMessage(this._channelId, body);

		const ttl = this._config.responseDeleteAfterMs(this._commandName, options.type);
		if (ttl !== null)
			setTimeout(() => {
				void client.deleteChannelMessage(output.channelId, output.id).catch(() => null);
			}, ttl).unref();

		return output.id;
	}

	/**
	 * Channel messages need no final answer.
	 */
	public finish(): Promise<void> {
		return Promise.resolve();
	}
}
