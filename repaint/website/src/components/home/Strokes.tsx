import type { CSSProperties } from "react";

/** How long light takes to run down each stroke, and where it starts (seconds). */
const STROKES: readonly (readonly [pace: number, offset: number])[] = [
	[26, 4],
	[34, 19],
	[22, 9],
	[30, 27],
	[38, 12],
	[24, 2],
	[32, 22],
	[28, 15],
	[36, 6],
	[22, 18],
	[30, 10],
	[26, 23],
	[34, 1]
];

/**
 * A ground of paint, rolled on from the top one stroke after another. Put it first in a `.scene`
 * that's `relative isolate overflow-hidden`.
 */
export function Strokes() {
	return (
		<div aria-hidden="true" className="absolute inset-x-0 top-0 -bottom-14 -z-10 flex">
			{STROKES.map(([pace, offset], index) => (
				<span
					key={index}
					className="stroke"
					style={
						{
							"--at": `${index * 50}ms`,
							"--pace": `${pace}s`,
							"--offset": `-${offset}s`
						} as CSSProperties
					}
				/>
			))}
		</div>
	);
}
