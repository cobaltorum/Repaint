import { createHash, randomBytes } from "node:crypto";

/**
 * The Crockford base32 alphabet, which leaves out I, L, O, and U.
 */
const KEY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * How many characters a key has, not counting its prefix and dashes. 20 characters carry 100 bits.
 */
const KEY_LENGTH = 20;

/**
 * How many characters each dash-separated group of a key has.
 */
const KEY_GROUP_LENGTH = 5;

/**
 * The text every key starts with.
 */
const KEY_PREFIX = "REPAINT";

/**
 * Normalizes a typed key: uppercases it, drops the prefix, dashes, and spaces, and reads
 * look-alike letters as the digits they stand for.
 *
 * @param code The key, as typed.
 * @returns The key's characters, or null when it can't be a key.
 */
export function normalizeTierKey(code: string): string | null {
	let characters = code.toUpperCase().replace(/[\s-]/g, "");

	// The prefix goes first: "REPAINT" holds an O and an I, which would otherwise become digits.
	if (characters.startsWith(KEY_PREFIX)) characters = characters.slice(KEY_PREFIX.length);
	characters = characters.replace(/[IL]/g, "1").replace(/O/g, "0");
	if (characters.length !== KEY_LENGTH) return null;
	if ([...characters].some(character => !KEY_ALPHABET.includes(character))) return null;

	return characters;
}

/**
 * Hashes a key's characters for storage and lookup.
 *
 * @param characters The normalized key.
 * @returns The SHA-256 hash, as hex.
 */
export function hashTierKey(characters: string): string {
	return createHash("sha256").update(characters).digest("hex");
}

/**
 * Draws a new key from a secure random source.
 *
 * @returns The key to hand out, such as "REPAINT-ABCDE-FGHJK-MNPQR-STVWX", and the hash to store.
 */
export function generateTierKey(): { readonly code: string; readonly hash: string } {
	let characters = "";

	// 256 is a multiple of the 32-character alphabet, so every character is equally likely.
	for (const byte of randomBytes(KEY_LENGTH))
		characters += KEY_ALPHABET[byte % KEY_ALPHABET.length];

	const groups: string[] = [];

	for (let index = 0; index < characters.length; index += KEY_GROUP_LENGTH)
		groups.push(characters.slice(index, index + KEY_GROUP_LENGTH));

	return { code: [KEY_PREFIX, ...groups].join("-"), hash: hashTierKey(characters) };
}
