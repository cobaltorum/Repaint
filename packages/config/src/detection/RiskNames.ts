/**
 * A name made ready to compare: lower case, without marks or symbols, and its letter pairs.
 */
export interface PreparedName {
	/** Its letters and numbers. */
	readonly letters: string;

	/** How many times each pair of neighbouring letters appears. */
	readonly pairs: ReadonlyMap<string, number>;
}

/**
 * The most letters of a name compared.
 */
const MAX_LETTERS = 64;

/**
 * Makes a name ready to compare. Accents, spaces, and symbols are dropped, so "J.o.h.n" and "John"
 * read alike.
 *
 * @param name The name.
 * @returns The prepared name.
 */
export function prepareName(name: string): PreparedName {
	const letters = name
		.slice(0, MAX_LETTERS)
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^\p{Letter}\p{Number}]/gu, "")
		.slice(0, MAX_LETTERS);
	const pairs = new Map<string, number>();

	for (let index = 0; index < letters.length - 1; index++) {
		const pair = letters.slice(index, index + 2);

		pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
	}

	return { letters, pairs };
}

/**
 * Measures how alike two names are, by the letter pairs they share.
 *
 * @param first One name.
 * @param second The other.
 * @returns From 0, nothing alike, to 1, the same.
 */
export function nameLikeness(first: PreparedName, second: PreparedName): number {
	if (first.letters.length < 2 || second.letters.length < 2) return 0;
	if (first.letters === second.letters) return 1;

	let shared = 0;

	for (const [pair, count] of first.pairs) {
		const other = second.pairs.get(pair);

		if (other) shared += Math.min(count, other);
	}

	return (2 * shared) / (first.letters.length - 1 + (second.letters.length - 1));
}
