/**
 * How a custom command run ended.
 */
export type DashboardCustomCommandRunStatus =
	"Completed" | "Failed" | "CooledDown" | "Denied" | "InvalidArguments" | "Errored" | "Paused";

/**
 * One recent run of a custom command.
 */
export interface DashboardCustomCommandRun {
	/** The run's identifier. */
	id: string;

	/** The command's name. */
	commandName: string;

	/** The member who ran it. */
	executorId: string;

	/** The member's username when it ran, when known. */
	executorName: string | null;

	/** The channel it ran in. */
	channelId: string;

	/** How it ended. */
	status: DashboardCustomCommandRunStatus;

	/** Why it ended early, when it did. */
	message: string | null;

	/** The path of the step that ended it, such as "steps.2.then.0". */
	stepPath: string | null;

	/** How many steps ran. */
	stepsRun: number;

	/** How long it took, in milliseconds. */
	durationMs: number;

	/** When it ran, as an ISO timestamp. */
	createdAt: string;
}
