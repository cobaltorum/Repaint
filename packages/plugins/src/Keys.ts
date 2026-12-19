/**
 * How a plugin key is written. The server and the key's ID are no secret: they say where a call
 * goes and which key to check.
 */
const KEY_PATTERN = /^tk1\.(\d{17,20})\.([a-z0-9]{8,32})\.([A-Za-z0-9_-]{43})$/;

/**
 * A plugin key's parts.
 */
export interface PluginKeyParts {
	/** The server it sends to. */
	readonly guildId: string;

	/** The key's ID. */
	readonly keyId: string;

	/** Its secret, of which only a hash is kept. */
	readonly secret: string;
}

/**
 * Reads a plugin key.
 *
 * @param key The key as sent.
 * @returns Its parts, or null for one that isn't a key.
 */
export function parsePluginKey(key: string): PluginKeyParts | null {
	const match = KEY_PATTERN.exec(key);
	const [, guildId, keyId, secret] = match ?? [];

	return guildId && keyId && secret ? { guildId, keyId, secret } : null;
}

/**
 * Writes a plugin key.
 *
 * @param parts The key's parts.
 * @returns The key.
 */
export function formatPluginKey({ guildId, keyId, secret }: PluginKeyParts): string {
	return `tk1.${guildId}.${keyId}.${secret}`;
}
