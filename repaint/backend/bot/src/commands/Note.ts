import {
	APIButtonComponentWithCustomId,
	RESTPostAPIApplicationCommandsJSONBody,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	ButtonStyle,
	ComponentType,
	InteractionContextType,
	PermissionFlagsBits,
	Snowflake
} from "@discordjs/core";
import { MAX_RECORD_ID, ModeratorNote, nextId } from "@repaint/database";
import {
	ResponseBody,
	ResponseRenderResult,
	createExecutorMemberVariables,
	createTargetMemberVariables,
	withControlRows
} from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member, User } from "@repaint/discord-core";
import { resolveInfractionListExecutors } from "@lib/infractions/Management.js";
import { client, database } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

/**
 * The note subcommands, which double as the message command's first argument.
 */
const NOTE_ACTIONS = ["add", "list", "edit", "remove"] as const;

/**
 * The longest note a moderator may write, leaving room for the list entry's timestamps.
 */
export const MAX_NOTE_LENGTH = 1_000;

/**
 * How many notes one list page shows, keeping the embed under Discord's size limit.
 */
const NOTES_PER_PAGE = 5;

/**
 * A note subcommand.
 */
type NoteAction = (typeof NOTE_ACTIONS)[number];

/**
 * A note list pagination direction.
 */
export type NotePaginationDirection = "f" | "p" | "n" | "l";

/**
 * The data needed to render one page of a user's notes.
 */
export interface NoteListOptions {
	/**
	 * The user whose notes are listed.
	 */
	readonly target: User;

	/**
	 * The member viewing the list, who alone may use its controls.
	 */
	readonly controller: Member;

	/**
	 * The requested page, clamped to the pages that exist.
	 */
	readonly page: number;

	/**
	 * The configuration of the guild the list belongs to.
	 */
	readonly config: GuildConfig;
}

/**
 * Lets moderators keep private notes on users. Notes are not infractions and never count
 * toward thresholds.
 */
export default class Note extends Command {
	public constructor() {
		super({
			name: "note",
			category: "Moderation",
			defaultAliases: ["notes"],
			examples: [
				"add @member Warned verbally in voice chat.",
				"list @member",
				"edit 123456789012345678 Warned twice in voice chat.",
				"remove 123456789012345678"
			],
			description: "Add, view, edit, or remove private moderator notes on a user."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		const contentOption = {
			name: "content",
			description: "The note's text.",
			type: ApplicationCommandOptionType.String,
			required: true,
			max_length: MAX_NOTE_LENGTH
		} as const;
		const idOption = {
			name: "id",
			description: "The ID of the note.",
			type: ApplicationCommandOptionType.Integer,
			required: true,
			min_value: 1,
			max_value: MAX_RECORD_ID
		} as const;

		return {
			name: this.name,
			description: this.description,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageMessages.toString(),
			options: [
				{
					name: "add",
					description: "Add a note to a user.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [
						{
							name: "user",
							description: "The user the note is about.",
							type: ApplicationCommandOptionType.User,
							required: true
						},
						contentOption
					]
				},
				{
					name: "list",
					description: "View the notes on a user.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [
						{
							name: "user",
							description: "The user whose notes are shown.",
							type: ApplicationCommandOptionType.User,
							required: true
						}
					]
				},
				{
					name: "edit",
					description: "Replace a note's text.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [idOption, contentOption]
				},
				{
					name: "remove",
					description: "Remove a note.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [idOption]
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const executor = interaction.member;

		switch (interaction.options.getSubcommand() as NoteAction) {
			case "add":
				return Note.add(
					interaction.options.getUser("user", true),
					interaction.options.getString("content", true),
					executor,
					config
				);
			case "list":
				return Note.renderList({
					target: interaction.options.getUser("user", true),
					controller: executor,
					page: 1,
					config
				});
			case "edit":
				return Note._edit(
					interaction.options.getInteger("id", true),
					interaction.options.getString("content", true),
					executor,
					config
				);
			case "remove":
				return Note._remove(
					interaction.options.getInteger("id", true),
					executor,
					config
				);
		}
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const executor = message.member!;
		const executorVariables = createExecutorMemberVariables(executor);
		const action = args.getString()?.toLowerCase();

		if (!NOTE_ACTIONS.includes(action as NoteAction)) return null; // Unknown subcommands are ignored.

		if (action === "add" || action === "list") {
			if (args.finished) return config.render("note.target_not_found", executorVariables);

			const target = await args.getUser();
			if (!target) return config.render("note.target_not_found", executorVariables);

			return action === "add"
				? Note.add(target, args.restString(), executor, config)
				: Note.renderList({ target, controller: executor, page: 1, config });
		}

		const id = args.getId();
		if (id === null) return config.render("note.id_required", executorVariables);

		return action === "edit"
			? Note._edit(id, args.restString(), executor, config)
			: Note._remove(id, executor, config);
	}

	/**
	 * Renders one page of a user's notes with pagination controls.
	 *
	 * @remarks Configured response components are replaced, so an override cannot break or
	 * impersonate the pagination controls.
	 * @param options The user, viewer, page, and configuration.
	 * @returns The rendered page, or the empty response when the user has no notes.
	 */
	public static async renderList(options: NoteListOptions): Promise<ResponseRenderResult> {
		const { target, controller, config } = options;
		const guildId = controller.guildId;

		const { count } = await database
			.selectFrom("ModeratorNote")
			.select(expression => expression.fn.countAll<string>().as("count"))
			.where("guild_id", "=", guildId)
			.where("target_id", "=", target.id)
			.executeTakeFirstOrThrow();

		const totalResults = Number(count);
		const totalPages = Math.max(Math.ceil(totalResults / NOTES_PER_PAGE), 1);
		const page = Math.min(Math.max(options.page, 1), totalPages);

		const resolvedTarget = await client
			.fetchGuildMember(guildId, target.id)
			.catch(() => target);

		const variables = {
			...createExecutorMemberVariables(controller),
			...createTargetMemberVariables(resolvedTarget),
			note_list_page: page,
			note_list_total_pages: totalPages,
			note_list_total_results: totalResults
		};

		if (!totalResults)
			return config.render("note.list_empty", { ...variables, note_list_entries: [] });

		const notes = await database
			.selectFrom("ModeratorNote")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("target_id", "=", target.id)
			.orderBy("created_at", "desc")
			.orderBy("id", "desc")
			.offset((page - 1) * NOTES_PER_PAGE)
			.limit(NOTES_PER_PAGE)
			.execute();

		const authors = await resolveInfractionListExecutors(guildId, [
			...new Set(notes.map(note => note.author_id))
		]);

		const response = config.render("note.list", {
			...variables,
			note_list_entries: notes.map(note => ({
				id: note.id,
				content: note.content,
				author_id: note.author_id,
				author_username: Note._username(authors.get(note.author_id)),
				created_timestamp: Note._timestamp(note.created_at),
				updated_timestamp: note.updated_at ? Note._timestamp(note.updated_at) : null
			}))
		});

		return Note._attachPagination(response, controller.id, target.id, page, totalPages);
	}

	/**
	 * Resolves the page a pagination button leads to.
	 *
	 * @param direction The selected direction.
	 * @param currentPage The page currently shown.
	 * @returns The requested page, which the renderer clamps.
	 */
	public static resolvePage(direction: NotePaginationDirection, currentPage: number): number {
		switch (direction) {
			case "f":
				return 1;
			case "p":
				return currentPage - 1;
			case "n":
				return currentPage + 1;
			case "l":
				return Number.MAX_SAFE_INTEGER;
		}
	}

	/**
	 * Adds a note to a user.
	 *
	 * @param target The user the note is about.
	 * @param content The note's text, or null when none was given.
	 * @param executor The moderator writing the note.
	 * @param config The guild configuration.
	 * @returns The rendered command response.
	 */
	public static async add(
		target: User,
		content: string | null,
		executor: Member,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const invalid = Note._validateContent(content, executor, config);
		if (invalid) return invalid;

		const note = await database
			.insertInto("ModeratorNote")
			.values({
				id: await nextId(database, executor.guildId, "ModeratorNote"),
				guild_id: executor.guildId,
				target_id: target.id,
				author_id: executor.id,
				content: content!.trim()
			})
			.returningAll()
			.executeTakeFirstOrThrow();

		const resolvedTarget = await client
			.fetchGuildMember(executor.guildId, target.id)
			.catch(() => target);

		return config.render("note.added", {
			...createExecutorMemberVariables(executor),
			...createTargetMemberVariables(resolvedTarget),
			...Note._noteVariables(note)
		});
	}

	/**
	 * Replaces a note's text.
	 *
	 * @param id The ID of the note.
	 * @param content The new text, or null when none was given.
	 * @param executor The moderator editing the note.
	 * @param config The guild configuration.
	 * @returns The rendered command response.
	 */
	private static async _edit(
		id: number,
		content: string | null,
		executor: Member,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const invalid = Note._validateContent(content, executor, config);
		if (invalid) return invalid;

		const note = await database
			.updateTable("ModeratorNote")
			.set({ content: content!.trim(), updated_at: new Date() })
			.where("id", "=", id)
			.where("guild_id", "=", executor.guildId)
			.returningAll()
			.executeTakeFirst();

		if (!note)
			return config.render("note.not_found", createExecutorMemberVariables(executor));

		return config.render("note.edited", {
			...createExecutorMemberVariables(executor),
			...Note._noteVariables(note)
		});
	}

	/**
	 * Removes a note.
	 *
	 * @param id The ID of the note.
	 * @param executor The moderator removing the note.
	 * @param config The guild configuration.
	 * @returns The rendered command response.
	 */
	private static async _remove(
		id: number,
		executor: Member,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const note = await database
			.deleteFrom("ModeratorNote")
			.where("id", "=", id)
			.where("guild_id", "=", executor.guildId)
			.returningAll()
			.executeTakeFirst();

		if (!note)
			return config.render("note.not_found", createExecutorMemberVariables(executor));

		return config.render("note.removed", {
			...createExecutorMemberVariables(executor),
			...Note._noteVariables(note)
		});
	}

	/**
	 * Checks a note's text.
	 *
	 * @param content The text given by the moderator.
	 * @param executor The moderator writing the note.
	 * @param config The guild configuration.
	 * @returns The rendered error, or null when the text is acceptable.
	 */
	private static _validateContent(
		content: string | null,
		executor: Member,
		config: GuildConfig
	): ResponseRenderResult | null {
		const variables = createExecutorMemberVariables(executor);
		const trimmed = content?.trim();

		if (!trimmed) return config.render("note.content_required", variables);
		if (trimmed.length > MAX_NOTE_LENGTH)
			return config.render("note.content_too_long", variables);

		return null;
	}

	/**
	 * Creates the variables describing one note.
	 *
	 * @param note The stored note.
	 * @returns The response variables.
	 */
	private static _noteVariables(note: ModeratorNote): {
		note_id: number;
		note_content: string;
		note_author_id: string;
	} {
		return { note_id: note.id, note_content: note.content, note_author_id: note.author_id };
	}

	/**
	 * Gets the username of a resolved note author.
	 *
	 * @param author The author's member or user, if it could be resolved.
	 * @returns The username, or "unknown" when the author could not be resolved.
	 */
	private static _username(author: Member | User | undefined): string {
		if (!author) return "unknown";

		return "user" in author ? author.user.username : author.username;
	}

	/**
	 * Converts a stored time into a Unix timestamp in seconds.
	 *
	 * @param date The stored time.
	 * @returns The timestamp.
	 */
	private static _timestamp(date: Date | string): number {
		return Math.floor(new Date(date).getTime() / 1_000);
	}

	/**
	 * Replaces configured components with the list's pagination row.
	 *
	 * @param response The rendered list.
	 * @param controllerId The member who may use the controls.
	 * @param targetId The user whose notes are listed.
	 * @param page The page shown.
	 * @param totalPages The number of pages.
	 * @returns The response with its pagination controls.
	 */
	private static _attachPagination(
		response: ResponseRenderResult,
		controllerId: Snowflake,
		targetId: Snowflake,
		page: number,
		totalPages: number
	): ResponseRenderResult {
		if (response.status !== "ready") return response;

		const button = (
			direction: NotePaginationDirection,
			label: string,
			isDisabled: boolean
		): APIButtonComponentWithCustomId => ({
			type: ComponentType.Button,
			style: ButtonStyle.Primary,
			label,
			custom_id: ["nl", direction, controllerId, targetId, page].join(":"),
			disabled: isDisabled
		});

		const components: NonNullable<ResponseBody["components"]> =
			totalPages === 1
				? []
				: [
						{
							type: ComponentType.ActionRow,
							components: [
								button("f", "«", page === 1),
								button("p", "←", page === 1),
								{
									type: ComponentType.Button,
									style: ButtonStyle.Secondary,
									label: `${page} / ${totalPages}`,
									custom_id: "nl:page",
									disabled: true
								},
								button("n", "→", page === totalPages),
								button("l", "»", page === totalPages)
							]
						}
					];

		return { ...response, body: withControlRows(response.body, components) };
	}
}
