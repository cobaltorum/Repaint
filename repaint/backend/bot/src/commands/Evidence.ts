import {
	ResponseRenderResult,
	createEvidenceListVariables,
	createExecutorMemberVariables,
	createInfractionVariables,
	createTargetMemberVariables
} from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { MAX_RECORD_ID, parseRecordId } from "@repaint/database";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command, CommandResponse } from "@handlers/Commands.js";
import { InfractionManager, resolveInfractionUsers } from "@lib/infractions/Infractions.js";
import { EVIDENCE_OPTION, EvidenceManager } from "@lib/infractions/Evidence.js";
import { EvidenceItem } from "@lib/infractions/EvidenceInput.js";
import {
	EvidenceFiles,
	FILES_FLAGS,
	FILE_OPTION,
	messageFiles,
	optionFiles
} from "@lib/infractions/MediaUpload.js";

/**
 * The words that pick a mode. Without one, the command adds evidence.
 */
const ADD = new Set(["add"]);
const DELETE = new Set(["delete", "remove"]);

/**
 * The slash command's file options, since each takes one file.
 */
const FILE_OPTION_NAMES = ["file", "file2", "file3", "file4", "file5"];

/**
 * Attaches evidence to infractions, and deletes it for members allowed to manage evidence.
 * There's no editing: a mistake is deleted and added again.
 */
export default class Evidence extends Command {
	public constructor() {
		super({
			name: "evidence",
			category: "Moderation",
			examples: [
				"https://discord.com/channels/1/2/3",
				"123456789012345678 https://discord.com/channels/1/2/3",
				"add 123456789012345678 https://example.com/a.png Spammed in general",
				"123456789012345678 --files",
				"delete 223456789012345678 323456789012345678"
			],
			defaultAliases: ["proof"],
			flags: FILES_FLAGS,
			// Saving files can take longer than Discord waits for an answer.
			acknowledgement: "defer",
			description: "Add evidence to an infraction, or delete evidence."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ModerateMembers.toString(),
			description: this.description,
			options: [
				{
					name: "add",
					description: "Add links, text or files to an infraction.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [
						EVIDENCE_OPTION,
						{
							name: "infraction",
							description:
								"The infraction's ID. Defaults to your last infraction.",
							type: ApplicationCommandOptionType.Integer,
							required: false,
							min_value: 1,
							max_value: MAX_RECORD_ID
						},
						...FILE_OPTION_NAMES.map(name => ({ ...FILE_OPTION, name }))
					]
				},
				{
					name: "delete",
					description:
						"Delete evidence by its ID, shown when inspecting an infraction.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [
						{
							name: "ids",
							description: "The evidence IDs, separated by spaces.",
							type: ApplicationCommandOptionType.String,
							required: true,
							max_length: 1_000
						}
					]
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<CommandResponse> | CommandResponse {
		const executor = interaction.member;

		if (interaction.options.getSubcommand() === "delete")
			return Evidence._delete(
				interaction.options.getString("ids", true).split(/\s+/),
				executor,
				config
			);

		return Evidence.add({
			id: interaction.options.getInteger("infraction"),
			words: EvidenceManager.words(interaction.options.getString("evidence")),
			files: optionFiles(
				...FILE_OPTION_NAMES.map(name => interaction.options.getAttachment(name))
			),
			executor,
			config
		});
	}

	public executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<CommandResponse> | CommandResponse {
		const executor = message.member!;
		const mode = args.getParsed(value => {
			const word = value.toLowerCase();
			return ADD.has(word) || DELETE.has(word) ? word : null;
		});
		const words = Evidence._rest(args);

		if (mode && DELETE.has(mode)) return Evidence._delete(words, executor, config);

		// A leading number is always the infraction's ID. Where no evidence follows, the error names it.
		const id = words[0] === undefined ? null : parseRecordId(words[0]);

		return Evidence.add({
			id,
			words: id === null ? words : words.slice(1),
			files: messageFiles(message, args, { isAutomatic: true, isDeliberate: true }),
			executor,
			config
		});
	}

	/**
	 * Takes the remaining arguments one by one, keeping a quoted argument's spaces.
	 *
	 * @param args The arguments.
	 * @returns The remaining words.
	 */
	private static _rest(args: Args): string[] {
		const words: string[] = [];

		for (let word = args.getString(); word !== null; word = args.getString())
			words.push(word);
		return words;
	}

	/**
	 * Adds evidence to one of the server's infractions.
	 *
	 * @param data The infraction ID, the evidence's words, the command's files, who's adding it,
	 * and the config.
	 * @returns The response.
	 */
	public static async add(data: {
		readonly id: number | null;
		readonly words: readonly string[];
		readonly files: EvidenceFiles;
		/** Makes one more item, once there's an infraction to add it to. */
		readonly makeItem?: () => Promise<EvidenceItem>;
		readonly executor: Member;
		readonly config: GuildConfig;
	}): Promise<CommandResponse> {
		const { id, executor, config } = data;
		const variables = createExecutorMemberVariables(executor);

		const read = EvidenceManager.read(data);
		if (read.refusal) return read.refusal;

		if (!read.items.length && !read.media && !data.makeItem)
			return config.render("evidence.items_required", { ...variables, infraction_id: id });

		const infraction =
			id !== null
				? await InfractionManager.getGuildInfraction(executor.guildId, id)
				: await InfractionManager.getLatestExecutorInfraction(
						executor.guildId,
						executor.id
					);

		if (!infraction)
			return id !== null
				? config.render("evidence.not_found", { ...variables, infraction_id: id })
				: config.render("evidence.id_required", variables);

		const media = await read.media?.finish(infraction);
		const made = await data.makeItem?.();
		const added = await EvidenceManager.add({
			infraction,
			executor,
			items: made ? [...read.items, made] : read.items,
			media: media?.stored,
			config
		});
		const failure = media?.failed.length
			? read.media!.renderFailure(infraction.id, media.failed)
			: null;
		if (failure && !added.length) return failure;

		const [users, evidence] = await Promise.all([
			resolveInfractionUsers(infraction),
			EvidenceManager.list(infraction)
		]);

		const response = config.render("evidence.added", {
			...variables,
			...createTargetMemberVariables(users.target),
			...createInfractionVariables(infraction),
			...createEvidenceListVariables("infraction_evidence", evidence),
			...createEvidenceListVariables(
				"evidence_added",
				added,
				evidence.length - added.length + 1
			)
		});

		return failure ? { ...response, followUp: Promise.resolve(failure) } : response;
	}

	/**
	 * Deletes evidence, for members allowed to manage it.
	 *
	 * @param ids The evidence IDs.
	 * @param executor Who's deleting it.
	 * @param config The server's configuration.
	 * @returns The response.
	 */
	private static async _delete(
		ids: readonly string[],
		executor: Member,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const variables = createExecutorMemberVariables(executor);

		if (!EvidenceManager.canManage(executor, config))
			return config.render("evidence.delete_forbidden", variables);

		const valid = ids.map(id => parseRecordId(id)).filter(id => id !== null);
		if (!valid.length) return config.render("evidence.ids_required", variables);

		const deleted = await EvidenceManager.delete({ ids: valid, executor, config });

		return deleted.length
			? config.render("evidence.deleted", {
					...variables,
					evidence_deleted_count: deleted.length
				})
			: config.render("evidence.delete_not_found", variables);
	}
}
