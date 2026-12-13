import { truncateText } from "../Compiler.js";
import type { ResponseVariableDefinitions, ResponseVariableValues } from "../Types.js";

/**
 * The characters of role mentions a review card holds before the text it quotes gives up room.
 */
const MENTION_ROOM = 400;

/**
 * The fewest characters a review card's quoted text keeps, however many roles it mentions.
 */
const MIN_QUOTED = 200;

/**
 * Creates preview values from response-variable metadata.
 *
 * @param definitions The response-variable metadata to read.
 * @returns Example values keyed like the supplied definitions.
 */
export function createResponseVariableExample<
	const Definitions extends ResponseVariableDefinitions
>(definitions: Definitions): ResponseVariableValues<Definitions> {
	return Object.fromEntries(
		Object.entries(definitions).map(([name, definition]) => [name, definition.example])
	) as ResponseVariableValues<Definitions>;
}

/**
 * Prefixes response-variable metadata while preserving its literal keys and value types.
 *
 * @param prefix The prefix added before every variable name.
 * @param definitions The response-variable metadata to prefix.
 * @returns A new definition map using the supplied prefix.
 */
export function prefixVariableDefinitions<
	const Prefix extends string,
	const Definitions extends ResponseVariableDefinitions
>(prefix: Prefix, definitions: Definitions) {
	return Object.fromEntries(
		Object.entries(definitions).map(([name, definition]) => [`${prefix}_${name}`, definition])
	) as {
		readonly [Name in keyof Definitions as `${Prefix}_${Name & string}`]: Definitions[Name];
	};
}

/**
 * Keeps `@everyone`, `@here` and role mentions in text a person wrote from pinging, by putting an
 * invisible character after the `@`. Messages that ping their notify roles allow role pings, so a
 * role mention left whole would ping too. User mentions are left alone.
 *
 * @param text Text a person wrote.
 * @returns The text, unable to ping everyone or a role.
 */
export function breakMassMentions(text: string): string {
	return text.replace(/@(?=everyone|here|&\d)/g, "@​");
}

/**
 * Applies {@link breakMassMentions} to text that may be missing.
 *
 * @param text Text a person wrote, or null.
 * @returns The text, unable to ping everyone, or null.
 */
export function breakNullableMassMentions(text: string | null): string | null {
	return text === null ? null : breakMassMentions(text);
}

/**
 * Shares one budget of characters among parts of a message, such as the messages a report card
 * quotes, since Discord limits a card's text as a whole. A short part keeps all of its text and
 * what it doesn't use goes to the longer ones, which are cut evenly. An empty part costs nothing.
 *
 * @param texts The parts, by name.
 * @param budget The characters the parts have together.
 * @param most The most characters any one part may have.
 * @returns The parts, shortened where needed.
 */
export function shareTextBudget<const Key extends string>(
	texts: Readonly<Record<Key, string>>,
	budget: number,
	most: number
): Record<Key, string> {
	const parts = (Object.entries(texts) as [Key, string][]).sort(
		([, first], [, second]) => first.length - second.length
	);
	const shared: Record<Key, string> = { ...texts };
	let left = budget;

	for (const [position, [key, text]] of parts.entries()) {
		const share = Math.min(most, Math.floor(left / (parts.length - position)));
		const cut = truncateText(text, Math.max(1, share));

		shared[key] = cut;
		left -= cut.length;
	}

	return shared;
}

/**
 * Narrows a review card's budget for quoted text so a long list of role mentions still fits.
 *
 * @param budget The characters the quoted text has when few roles are mentioned.
 * @param mentionLength The characters of the role mentions on the same card.
 * @returns The characters left for the quoted text.
 */
export function fitQuotedBudget(budget: number, mentionLength: number): number {
	return Math.max(MIN_QUOTED, budget - Math.max(0, mentionLength - MENTION_ROOM));
}
