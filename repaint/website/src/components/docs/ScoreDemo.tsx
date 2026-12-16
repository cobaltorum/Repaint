import { useState } from "react";
import { cn } from "@/lib/Utils";
import { Switch } from "@/components/ui/Switch";

/** A flow's starting settings. */
const THRESHOLD = 100;
const STRONG = 60;
const KINDS = 2;

/** Signals to try, with the weights they start with in Repaint. */
const SIGNALS = [
	{ name: "Young account", detail: "Their Discord account is four days old", weight: 25 },
	{ name: "Member reports", detail: "Someone reported one of their messages", weight: 40 },
	{ name: "Mass mention", detail: "One message mentioned nine people", weight: 40 },
	{
		name: "Linked to a banned account",
		detail: "May be the same person as someone you banned",
		weight: 80
	},
	{ name: "A custom signal", detail: "“Insults aimed at another member”", weight: 100 }
];

/**
 * A member's score to play with: turn signals on and see whether a case would open, by the same
 * rule the bot uses.
 */
export function ScoreDemo() {
	const [on, setOn] = useState<ReadonlySet<string>>(new Set(["Young account"]));
	const counted = SIGNALS.filter(signal => on.has(signal.name));
	const score = counted.reduce((total, signal) => total + signal.weight, 0);
	const isStrong = counted.some(signal => signal.weight >= STRONG);
	const opens = score >= THRESHOLD && (isStrong || counted.length >= KINDS);

	const verdict = opens
		? isStrong
			? `A case opens. The score reached ${THRESHOLD}, and one signal weighs ${STRONG} or more.`
			: `A case opens. The score reached ${THRESHOLD} from ${counted.length} different signals.`
		: score === 0
			? "Nothing is known about this member."
			: `No case. The score is ${THRESHOLD - score} short of ${THRESHOLD}, so Repaint keeps waiting.`;

	return (
		<div className="my-8 overflow-hidden rounded-[14px] border bg-card">
			<div className="divide-y">
				{SIGNALS.map(signal => (
					<label
						key={signal.name}
						className="flex cursor-pointer items-center gap-4 px-5 py-3.5 transition-colors hover:bg-card-hover"
					>
						<Switch
							checked={on.has(signal.name)}
							onCheckedChange={checked =>
								setOn(previous => {
									const next = new Set(previous);
									if (checked) next.add(signal.name);
									else next.delete(signal.name);
									return next;
								})
							}
						/>
						<span className="min-w-0 flex-1">
							<span className="block font-semibold text-foreground">
								{signal.name}
							</span>
							<span className="block text-[14.5px] leading-[1.45] text-subtle">
								{signal.detail}
							</span>
						</span>
						<span className="text-[17px] font-semibold text-foreground tabular-nums">
							+{signal.weight}
						</span>
					</label>
				))}
			</div>
			<div className="bg-topbar px-5 py-5">
				<div className="flex items-baseline justify-between gap-4">
					<span className="text-[17px] font-semibold text-foreground">Score</span>
					<span className="text-[30px] leading-none font-bold text-foreground tabular-nums">
						{score}
					</span>
				</div>
				<div className="relative mt-3 h-2.5 overflow-hidden rounded-full bg-secondary">
					<div
						className={cn(
							"h-full w-full origin-left rounded-full transition-[transform,background-color] duration-300 ease-out-quint",
							opens ? "bg-destructive" : "bg-primary"
						)}
						style={{ transform: `scaleX(${Math.min(score / THRESHOLD, 1)})` }}
					/>
				</div>
				<p aria-live="polite" className="mt-3.5 leading-[1.5]">
					{verdict}
				</p>
			</div>
		</div>
	);
}
