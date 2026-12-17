/**
 * Reads which server a sign-in through Discord syncs command permissions for. Its state ends in the
 * server's ID, which an ordinary sign-in's doesn't have.
 *
 * @param state The OAuth2 state Discord returned.
 * @returns The server's ID, or null for an ordinary sign-in.
 */
export function syncedServer(state: string | undefined): string | null {
	return state?.match(/^[\w-]+\.(\d{17,20})$/)?.[1] ?? null;
}
