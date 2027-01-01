import { useServerFn } from "@tanstack/react-start";
import type { DashboardPerson } from "@repaint/dashboard-contracts";
import { useEffect, useMemo, useState } from "react";
import { loadNames } from "@/server/ModerationDashboard";

/**
 * The most people the bot names at once.
 */
const MAX_NAMES = 100;

/**
 * How often the same people are asked for before they stay as IDs.
 */
const MAX_TRIES = 6;

/**
 * Fills in the names a page was sent without. The bot sends a page before Discord has named
 * everyone on it, so the page shows at once and the names follow.
 *
 * @param guildId The server.
 * @param value What the bot sent.
 * @returns The same value, with the names known by now.
 */
export function useNames<Value>(guildId: string, value: Value): Value {
	const load = useServerFn(loadNames);
	// By server and user, since a name differs from server to server.
	const [known, setKnown] = useState<ReadonlyMap<string, DashboardPerson>>(new Map());
	const unnamed = useMemo(
		() =>
			[...findUnnamed(value)]
				.filter(id => !known.has(`${guildId}:${id}`))
				.slice(0, MAX_NAMES),
		[guildId, value, known]
	);

	useEffect(() => {
		if (!unnamed.length) return;

		let isCurrent = true;
		const ask = async () => {
			// Any answer changes who is left, which starts this afresh for them.
			for (let tries = 0; isCurrent && tries < MAX_TRIES; tries++) {
				const people = await load({ data: { guildId, userIds: unnamed } });

				if (!isCurrent || !people.length) continue;

				setKnown(
					held =>
						new Map([
							...held,
							...people.map(
								person => [`${guildId}:${person.id}`, person] as const
							)
						])
				);
				return;
			}
		};

		// The IDs shown until now still say who it is.
		ask().catch((error: unknown) => console.error("Could not load names.", error));
		return () => {
			isCurrent = false;
		};
	}, [guildId, unnamed.join()]);

	return useMemo(
		() => fillNames(value, id => known.get(`${guildId}:${id}`)),
		[guildId, value, known]
	);
}

/**
 * Checks whether something is a person sent without a name.
 *
 * @param value The value.
 * @returns Whether it is.
 */
function isUnnamed(value: object): value is DashboardPerson {
	return (
		"id" in value &&
		"name" in value &&
		"username" in value &&
		value.name === null &&
		value.username === null
	);
}

/**
 * Finds everyone in a value who was sent without a name.
 *
 * @param value The value, as plain data.
 * @param found The IDs found so far.
 * @returns Their IDs.
 */
export function findUnnamed(value: unknown, found = new Set<string>()): Set<string> {
	if (typeof value !== "object" || value === null) return found;

	if (isUnnamed(value)) found.add(value.id);
	else for (const child of Object.values(value)) findUnnamed(child, found);

	return found;
}

/**
 * Puts names in a value, for whoever was sent without one.
 *
 * @param value The value, as plain data.
 * @param nameOf Gets who an ID is, once known.
 * @returns A copy with the names, or the same value where nothing changed.
 */
export function fillNames<Value>(
	value: Value,
	nameOf: (id: string) => DashboardPerson | undefined
): Value {
	if (typeof value !== "object" || value === null) return value;
	if (isUnnamed(value)) return (nameOf(value.id) as Value | undefined) ?? value;

	const entries = Object.entries(value);
	const filled = entries.map(([key, child]) => [key, fillNames(child, nameOf)] as const);

	if (filled.every(([, child], index) => child === entries[index]![1])) return value;

	return (
		Array.isArray(value) ? filled.map(([, child]) => child) : Object.fromEntries(filled)
	) as Value;
}
