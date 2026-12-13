import { Snowflake } from "@discordjs/core";
import {
	DashboardCustomCommandRun,
	rpcRequestCustomCommandRuns
} from "@repaint/dashboard-contracts";
import {
	CustomCommandRunStatus,
	CustomCommandSession,
	CustomCommandSessionKind,
	nextId
} from "@repaint/database";
import { parseDuration } from "@repaint/utils";
import { RequestOutput, ResponseInput } from "@repaint/rpc";
import { captureError, isDiscordNotFoundError } from "@lib/Utils.js";
import { database, gatewayRedis, client } from "@root/Runtime.js";
import { ChannelReplier } from "./Replies.js";
import { readSavedSession, restorePromptMessage, RunEntry } from "./Runner.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { CustomCommand } from "@handlers/GuildCommands.js";
import { DashboardContext } from "@lib/Dashboard.js";

/**
 * How long run records are kept.
 */
const RunRetentionMs = 14 * 24 * 60 * 60 * 1_000;

/**
 * One finished run, as recorded.
 */
export interface CustomCommandRunRecord {
	/** The server. */
	readonly guildId: Snowflake;

	/** The command's name. */
	readonly commandName: string;

	/** The member who ran it. */
	readonly executorId: Snowflake;

	/** The member's username when it ran. */
	readonly executorName: string;

	/** The channel it ran in. */
	readonly channelId: Snowflake;

	/** How it ended. */
	readonly status: CustomCommandRunStatus;

	/** Why it ended early, when it did. */
	readonly message: string | null;

	/** The path of the step that ended it, when one did. */
	readonly stepPath: string | null;

	/** How many steps ran. */
	readonly stepsRun: number;

	/** How long it took, in milliseconds. */
	readonly durationMs: number;
}

/**
 * Stores a finished run. Failures are reported but never affect the command.
 *
 * @param record The run.
 */
export function recordRun(record: CustomCommandRunRecord): void {
	void database
		.transaction()
		.execute(async transaction =>
			transaction
				.insertInto("CustomCommandRun")
				.values({
					id: await nextId(transaction, record.guildId, "CustomCommandRun"),
					guild_id: record.guildId,
					command_name: record.commandName,
					executor_id: record.executorId,
					executor_name: record.executorName,
					channel_id: record.channelId,
					status: record.status,
					message: record.message?.slice(0, 500) ?? null,
					step_path: record.stepPath,
					steps_run: record.stepsRun,
					duration_ms: Math.round(record.durationMs)
				})
				.execute()
		)
		.catch(error =>
			captureError(error, "Could not record a custom command run.", {
				guildId: record.guildId,
				commandName: record.commandName
			})
		);
}

/**
 * Deletes run records older than the retention period.
 */
export async function deleteExpiredRuns(): Promise<void> {
	await database
		.deleteFrom("CustomCommandRun")
		.where("created_at", "<", new Date(Date.now() - RunRetentionMs))
		.execute();
}

/**
 * Starts a command's cooldown, unless one is already running.
 *
 * @param data The server, the command, who the cooldown applies to, and its duration.
 * @returns Null when the run may go ahead, or when the running cooldown ends, in milliseconds
 *   since the epoch.
 */
export async function claimCooldown(data: {
	guildId: Snowflake;
	commandName: string;
	subjectId: Snowflake;
	duration: string;
}): Promise<number | null> {
	const durationMs = parseDuration(data.duration);
	if (durationMs === null) return null;

	const key = `repaint:custom-command-cooldown:${data.guildId}:${data.commandName}:${data.subjectId}`;
	const claimed = await gatewayRedis.set(key, "1", "PX", durationMs, "NX");
	if (claimed === "OK") return null;

	const remaining = await gatewayRedis.pttl(key);
	return Date.now() + Math.max(remaining, 0);
}

/**
 * Reads a command's newest runs for the dashboard.
 *
 * @param guildId The server.
 * @param commandName The command.
 * @returns Up to 25 runs, newest first.
 */
export async function listRuns(
	guildId: Snowflake,
	commandName: string
): Promise<DashboardCustomCommandRun[]> {
	const runs = await database
		.selectFrom("CustomCommandRun")
		.selectAll()
		.where("guild_id", "=", guildId)
		.where("command_name", "=", commandName)
		.orderBy("created_at", "desc")
		.orderBy("id", "desc")
		.limit(25)
		.execute();

	return runs.map(run => ({
		id: run.id,
		commandName: run.command_name,
		executorId: run.executor_id,
		executorName: run.executor_name,
		channelId: run.channel_id,
		status: run.status,
		message: run.message,
		stepPath: run.step_path,
		stepsRun: run.steps_run,
		durationMs: run.duration_ms,
		createdAt: run.created_at.toISOString()
	}));
}

/**
 * The most scheduled runs started in one pass.
 */
const ScheduledBatchSize = 25;

/**
 * Runs scheduled steps that are due and clears prompts that expired.
 */
export async function processCustomCommandSessions(): Promise<void> {
	await Promise.all([runDueSchedules(), clearExpiredPrompts()]);
}

/**
 * Starts the scheduled steps that are due. Each is claimed before it runs, so only one worker
 * runs it, and the member's access is checked again first.
 */
async function runDueSchedules(): Promise<void> {
	const due = await database
		.selectFrom("CustomCommandSession")
		.select("id")
		.where("kind", "=", CustomCommandSessionKind.Schedule)
		.where("due_at", "<=", new Date())
		.orderBy("due_at")
		.limit(ScheduledBatchSize)
		.execute();
	if (!due.length) return;

	const sessions = await database
		.deleteFrom("CustomCommandSession")
		.where(
			"id",
			"in",
			due.map(session => session.id)
		)
		.returningAll()
		.execute();

	for (const session of sessions) {
		try {
			await continueSession(session, () => ({
				kind: "scheduled",
				schedulePath: session.step_path
			}));
		} catch (error) {
			captureError(error, "Run scheduled custom command steps.", {
				guildId: session.guild_id,
				commandName: session.command_name
			});
		}
	}
}

/**
 * Continues one claimed session as the member who ran the command, unless the command changed
 * or the member lost access.
 *
 * @param session The claimed session.
 * @param entryFor Where the run continues, or null when nothing runs.
 */
async function continueSession(
	session: CustomCommandSession,
	entryFor: (command: CustomCommand) => RunEntry | null
): Promise<void> {
	const config = await ConfigManager.getGuildConfig(session.guild_id);
	const command = config.customCommands.find(
		candidate => candidate.name === session.command_name
	);
	if (!command || command.definitionHash !== session.definition_hash) return;

	const entry = entryFor(command);
	if (!entry) return;

	const executor = await client
		.fetchGuildMember(session.guild_id, session.executor_id)
		.catch(error => {
			if (isDiscordNotFoundError(error)) return null;
			throw error;
		});
	const channel = await client.fetchChannel(session.channel_id).catch(error => {
		if (isDiscordNotFoundError(error)) return null;
		throw error;
	});
	if (!executor || !channel?.isGuildBased()) return;

	if (!(await config.canExecuteApplicationCommand(executor, command.name))) {
		recordRun({
			guildId: session.guild_id,
			commandName: command.name,
			executorId: executor.id,
			executorName: executor.user.username,
			channelId: channel.id,
			status: CustomCommandRunStatus.Denied,
			message: "The member lost access before the steps ran.",
			stepPath: session.step_path,
			stepsRun: 0,
			durationMs: 0
		});
		return;
	}

	const saved = readSavedSession(session.values);

	await command.continueRun({
		config,
		executor,
		channel,
		values: saved.variables,
		loops: saved.loops,
		entry,
		replier: new ChannelReplier({ channelId: channel.id, config, commandName: command.name })
	});
}

/**
 * Removes expired prompts and the buttons of the ones Repaint can still edit, then runs their
 * steps for when they expire. A prompt pressed many times continues after itself.
 */
async function clearExpiredPrompts(): Promise<void> {
	const expired = await database
		.deleteFrom("CustomCommandSession")
		.where("kind", "=", CustomCommandSessionKind.Prompt)
		.where("due_at", "<=", new Date())
		.returningAll()
		.execute();

	await Promise.all(
		expired
			.filter(session => session.message_id !== null)
			.map(session =>
				restorePromptMessage({
					channelId: session.channel_id,
					messageId: session.message_id!,
					prompt: readSavedSession(session.values).prompt,
					buttons: null
				})
			)
	);

	for (const session of expired) {
		try {
			await continueSession(session, command => {
				const prompt = command.findPrompt(session.step_path);
				if (!prompt || (prompt.presses === "once" && !prompt.expired.length))
					return null;

				return {
					kind: "expire",
					promptPath: session.step_path,
					root: readSavedSession(session.values).root,
					continues: prompt.presses === "many"
				};
			});
		} catch (error) {
			captureError(error, "Run a custom command's steps for an expired prompt.", {
				guildId: session.guild_id,
				commandName: session.command_name
			});
		}
	}
}

/**
 * Reads a custom command's newest runs.
 *
 * @param context The authorized guild.
 * @param request The command.
 * @returns The runs, newest first.
 */
export function getCustomCommandRuns(
	context: DashboardContext,
	request: RequestOutput<typeof rpcRequestCustomCommandRuns>
): Promise<ResponseInput<typeof rpcRequestCustomCommandRuns>> {
	return listRuns(context.guild.id, request.commandName);
}
