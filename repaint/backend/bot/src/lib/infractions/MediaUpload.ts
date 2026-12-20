import { ApplicationCommandOptionType, GuildPremiumTier, Snowflake } from "@discordjs/core";
import { Infraction } from "@repaint/database";
import { Attachment, GuildMessage, Member, Message } from "@repaint/discord-core";
import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import { client, log } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { isDiscordMediaURL } from "@lib/detection/content/Media.js";
import { captureError } from "@lib/Utils.js";
import {
	DownloadedFile,
	FailedFile,
	MediaEvidence,
	MediaResult
} from "@lib/infractions/MediaEvidence.js";

const MEGABYTE = 1_048_576;

/** The biggest file saved, whatever the server's own limit, so memory stays bounded. */
const MAX_FILE_BYTES = 50 * MEGABYTE;

/** The most one command may save, in bytes. The response naming refused files says this too. */
const MAX_UPLOAD_BYTES = 100 * MEGABYTE;

/** How many commands' files one worker holds in memory at once. */
const MAX_UPLOADS = 3;

/** How long downloading a file may take, in milliseconds. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

/**
 * Saves the files of the message a command replies to, even when the server doesn't by default.
 */
const FILES_FLAG = { keys: ["files", "f"], parseValue: false };

/**
 * Leaves out the files of the message a command replies to, even when the server saves them.
 */
const NO_FILES_FLAG = { keys: ["no-files", "nf"], parseValue: false };

/**
 * The message flags that override whether a replied message's files are saved.
 */
export const FILES_FLAGS = [FILES_FLAG, NO_FILES_FLAG];

/**
 * The slash command option punishment commands take a file with.
 */
export const FILE_OPTION = {
	name: "file",
	type: ApplicationCommandOptionType.Attachment,
	description: "A file backing the infraction, when the server saves files as evidence.",
	required: false
} as const;

/**
 * The files a command could save, before the server's settings are applied.
 */
export interface EvidenceFiles {
	/** Files given with the command. */
	readonly attached: readonly Attachment[];

	/** Files on the message the command replies to. */
	readonly replied: readonly Attachment[];

	/** Whether the server's setting decides on the replied message's files. */
	readonly isAutomatic: boolean;

	/** Whether the command asks to save the replied message's files. */
	readonly isWanted: boolean;

	/** Whether the command asks not to. */
	readonly isUnwanted: boolean;

	/** Whether attached files can only mean evidence, so a server that saves none says so. */
	readonly isDeliberate: boolean;
}

/**
 * Gathers the files of a message command.
 *
 * @param message The command's message.
 * @param args Its arguments, for the flags.
 * @param options Whether the replied message's files may be saved without asking, and whether
 * attached files can only mean evidence.
 * @returns The files.
 */
export function messageFiles(
	message: GuildMessage,
	args: Args,
	options: { readonly isAutomatic: boolean; readonly isDeliberate?: boolean }
): EvidenceFiles {
	const replied = message.referencedMessage;

	return {
		attached: message.attachments,
		replied: replied?.channelId === message.channelId ? replied.attachments : [],
		isAutomatic: options.isAutomatic,
		isWanted: args.hasFlag(...FILES_FLAG.keys),
		isUnwanted: args.hasFlag(...NO_FILES_FLAG.keys),
		isDeliberate: options.isDeliberate ?? false
	};
}

/**
 * Gathers the files of a slash command.
 *
 * @param attached Its file options, null where one wasn't given.
 * @returns The files.
 */
export function optionFiles(...attached: readonly (Attachment | null)[]): EvidenceFiles {
	return {
		attached: attached.filter(file => file !== null),
		replied: [],
		isAutomatic: false,
		isWanted: false,
		isUnwanted: false,
		isDeliberate: true
	};
}

/**
 * Gathers the files of a message whose menu a command was run from, which count like the files of
 * a message that's replied to.
 *
 * @param message The message, or null when it's gone.
 * @returns The files.
 */
export function menuFiles(message: Message | null): EvidenceFiles {
	return {
		attached: [],
		replied: message?.attachments ?? [],
		isAutomatic: true,
		isWanted: false,
		isUnwanted: false,
		isDeliberate: false
	};
}

/**
 * Picks which of a command's files to save.
 *
 * @param files The command's files.
 * @param hasEvidence Whether the command gives other evidence.
 * @param config The server's configuration.
 * @returns The files, or why the command is refused.
 */
export function selectFiles(
	files: EvidenceFiles,
	hasEvidence: boolean,
	config: GuildConfig
): readonly Attachment[] | "conflict" | "disabled" {
	if (files.isWanted && files.isUnwanted) return "conflict";

	if (!MediaEvidence.isEnabled(config)) {
		const isGiven = files.attached.length > 0 && (files.isDeliberate || hasEvidence);
		return isGiven || files.isWanted ? "disabled" : [];
	}

	const isReplySaved =
		files.isWanted ||
		(files.isAutomatic &&
			!files.isUnwanted &&
			config.data.infractions.media_evidence.save_replied_files);

	return isReplySaved ? [...files.attached, ...files.replied] : files.attached;
}

/** Uploads being made. */
let activeUploads = 0;

/** Uploads waiting for a place, the oldest first. */
const waitingUploads: (() => void)[] = [];

/**
 * Runs an upload once there's a place for it.
 *
 * @param work The upload.
 * @returns What it returned.
 */
async function inUploadSlot<Result>(work: () => Promise<Result>): Promise<Result> {
	if (activeUploads < MAX_UPLOADS) activeUploads += 1;
	// Whoever finishes hands its place over, so the count doesn't change.
	else await new Promise<void>(resolve => waitingUploads.push(resolve));

	try {
		return await work();
	} finally {
		const next = waitingUploads.shift();

		if (next) next();
		else activeUploads -= 1;
	}
}

/**
 * Gets the biggest file that can be saved in a server.
 *
 * @param guildId The server.
 * @returns The limit in bytes.
 */
function fileLimit(guildId: Snowflake): number {
	const tier = client.state.guilds.get(guildId)?.premiumTier ?? GuildPremiumTier.None;

	return tier >= GuildPremiumTier.Tier2 ? MAX_FILE_BYTES : 20 * MEGABYTE;
}

/**
 * Downloads an attachment from Discord.
 *
 * @param file The attachment.
 * @param limit The most bytes to read. The size Discord lists isn't used, since what it serves
 * can differ.
 * @returns Its bytes.
 * @throws When it's not on Discord's own hosts, is gone, or is over the limit.
 */
async function download(file: Attachment, limit: number): Promise<Buffer> {
	if (!isDiscordMediaURL(file.url)) throw new Error("The file isn't hosted by Discord.");

	const response = await fetch(file.url, {
		redirect: "error",
		signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
	});
	if (!response.ok || !response.body) throw new Error(`Discord answered ${response.status}.`);

	const chunks: Uint8Array[] = [];
	let size = 0;

	for await (const chunk of response.body) {
		size += chunk.byteLength;
		if (size > limit) throw new Error("The file is over the limit.");
		chunks.push(chunk);
	}

	return Buffer.concat(chunks);
}

/**
 * One command's files on their way to the evidence channel. They're downloaded while the
 * punishment is given, since what follows it can delete the originals, and posted once its
 * infraction exists.
 */
export class MediaUpload {
	private readonly _infraction = Promise.withResolvers<Infraction | null>();
	private _result: Promise<MediaResult> | null = null;

	public constructor(
		private readonly _files: readonly Attachment[],
		private readonly _executor: Member,
		private readonly _config: GuildConfig
	) {}

	/**
	 * Starts downloading. {@link MediaUpload.finish} has to be called afterwards, whatever happens,
	 * or the upload keeps its place.
	 *
	 * @returns What will have been saved.
	 */
	public start(): Promise<MediaResult> {
		this._result ??= inUploadSlot(() => this._run()).catch(error => {
			captureError(error, "Save evidence files.", { guildId: this._config.id });
			return {
				stored: [],
				failed: this._files.map((file): FailedFile => ({
					name: file.filename,
					problem: "not_posted"
				}))
			};
		});

		return this._result;
	}

	/**
	 * Posts the files for an infraction.
	 *
	 * @param infraction The infraction, or null to drop the files because there is none.
	 * @returns What was saved. It never rejects.
	 */
	public finish(infraction: Infraction | null): Promise<MediaResult> {
		this._infraction.resolve(infraction);
		return this.start();
	}

	/**
	 * Builds the response naming the files that weren't saved.
	 *
	 * @param infractionId The infraction they were for.
	 * @param failed The files.
	 * @returns The response.
	 */
	public renderFailure(
		infractionId: number,
		failed: readonly FailedFile[]
	): ResponseRenderResult {
		return this._config.render("evidence.files_failed", {
			...createExecutorMemberVariables(this._executor),
			infraction_id: infractionId,
			file_limit_mb: fileLimit(this._config.id) / MEGABYTE,
			failed_files: failed.map(file => ({
				name: file.name,
				is_too_big: file.problem === "too_big",
				is_unavailable: file.problem === "unavailable"
			}))
		});
	}

	/**
	 * Downloads the files, waits for the infraction, and posts them.
	 *
	 * @returns What was saved.
	 */
	private async _run(): Promise<MediaResult> {
		const limit = fileLimit(this._config.id);
		const failed: FailedFile[] = [];
		let budget = MAX_UPLOAD_BYTES;

		const downloads = this._files.map(async (file): Promise<DownloadedFile | null> => {
			if (file.size > limit || file.size > budget) {
				failed.push({ name: file.filename, problem: "too_big" });
				return null;
			}
			budget -= file.size;

			try {
				return {
					name: file.filename,
					contentType: file.contentType,
					data: await download(file, limit)
				};
			} catch (error) {
				log.warn(
					{ err: error, guildId: this._config.id, size: file.size },
					"Could not download an evidence file."
				);
				failed.push({ name: file.filename, problem: "unavailable" });
				return null;
			}
		});

		const files = (await Promise.all(downloads)).filter(file => file !== null);
		const infraction = await this._infraction.promise;
		if (!infraction || !files.length) return { stored: [], failed };

		const posted = await MediaEvidence.post({
			infraction,
			files,
			authorId: this._executor.id,
			config: this._config
		});

		return { stored: posted.stored, failed: [...failed, ...posted.failed] };
	}
}
