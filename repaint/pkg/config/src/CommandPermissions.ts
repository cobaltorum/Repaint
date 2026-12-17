import { type CommandSwitches, isCommandEnabled } from "./Commands.js";

/** Every command v1 and Repaint both have. */
export const V1_COMMANDS: ReadonlySet<string> = new Set([
	"highlights",
	"ping",
	"quick",
	"Report Message",
	"reports",
	"request"
]);

/**
 * One permission override as Discord gives it.
 */
export interface SavedOverride {
	/** The role, member, or channel. */
	readonly id: string;
	/** 1 for a role, 2 for a member, 3 for a channel. */
	readonly type: number;
	/** Whether it may use the command, rather than may not. */
	readonly permission: boolean;
}

/**
 * The overrides of one command, or of the whole app when it has no name.
 */
export interface SavedCommand {
	readonly name: string | null;
	readonly permissions: readonly SavedOverride[];
}

/**
 * Picks the saved commands whose overrides must be set again: those Repaint has too, and has on in
 * this server. A command that's off isn't registered, so it can't have any.
 *
 * @param saved The server's saved overrides.
 * @param config Its settings.
 * @returns The commands.
 */
export function commandsToSync(
	saved: readonly SavedCommand[],
	config: CommandSwitches
): (SavedCommand & { readonly name: string })[] {
	return saved.filter(
		(command): command is SavedCommand & { readonly name: string } =>
			command.name !== null &&
			V1_COMMANDS.has(command.name) &&
			command.permissions.length > 0 &&
			isCommandEnabled(command.name, config)
	);
}
