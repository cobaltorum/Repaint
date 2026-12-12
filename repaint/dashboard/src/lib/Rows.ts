import { useRef, useState } from "react";

/**
 * Keys that stay with each row of a list while rows are added and removed, and which rows were just
 * added. Positions shift when a row is removed, so they can't be keys.
 */
export function useRowKeys(count: number) {
	const next = useRef(0);
	const [keys, setKeys] = useState<number[]>(() =>
		Array.from({ length: count }, () => next.current++)
	);
	const [added, setAdded] = useState<ReadonlySet<number>>(new Set());
	let current = keys;

	// The list changed some other way, such as discarding changes: start over.
	if (keys.length !== count) {
		current = Array.from({ length: count }, () => next.current++);
		setKeys(current);
	}

	return {
		keys: current,
		isNew: (key: number) => added.has(key),
		add: () => {
			const key = next.current++;

			setKeys([...current, key]);
			setAdded(new Set(added).add(key));
		},
		remove: (index: number) => setKeys(current.filter((_, position) => position !== index))
	};
}
