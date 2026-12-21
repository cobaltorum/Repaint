/**
 * Developer mode: one of Repaint's own developers can open and change any server's settings, with
 * no access to it in Discord, to help its owner or find a fault. It opens settings only, never the
 * moderation dashboard.
 */
export interface DashboardDeveloperMode {
	/** Whether the user is one of Repaint's developers, so whether they see the switch at all. */
	readonly isDeveloper: boolean;
	/** Whether the mode is on now. */
	readonly isOn: boolean;
}

/**
 * Names the Redis key that exists while a developer's mode is on. Only the bot sets it, and it
 * checks the user is still a developer each time it reads it.
 *
 * @param userId The developer.
 * @returns The key.
 */
export function developerModeKey(userId: string): string {
	return `repaint:developer-mode:${userId}`;
}
