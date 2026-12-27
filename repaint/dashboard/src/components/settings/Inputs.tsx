import { useState, useEffect, useRef, useId, type ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/Utils";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue
} from "@/components/ui/Select";

/**
 * A whole number from a minimum (1 by default) to a maximum. Out-of-range amounts say so and keep the saved value.
 */
export function CountInput({
	label,
	value,
	minimum = 1,
	maximum,
	onChange
}: {
	readonly label: string;
	readonly value: number;
	readonly minimum?: number;
	readonly maximum: number;
	readonly onChange: (value: number) => void;
}) {
	const [text, setText] = useState<string | null>(null);
	const amount = Number(text ?? value);
	const isValid = Number.isInteger(amount) && amount >= minimum && amount <= maximum;

	return (
		<div className="grid justify-items-end gap-1">
			<input
				type="number"
				inputMode="numeric"
				min={minimum}
				max={maximum}
				aria-label={label}
				aria-invalid={isValid ? undefined : true}
				value={text ?? String(value)}
				className="h-10 w-24 rounded-sm bg-secondary px-3 text-[15.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:ring-2 aria-invalid:ring-destructive"
				onChange={event => {
					const next = Number(event.target.value);

					setText(event.target.value);
					if (Number.isInteger(next) && next >= minimum && next <= maximum)
						onChange(next);
				}}
				onBlur={() => setText(null)}
			/>
			{isValid ? null : (
				<span className="text-[14px] whitespace-nowrap text-destructive animate-in fade-in">
					{minimum} to {maximum}
				</span>
			)}
		</div>
	);
}

/**
 * The units a delay is entered in, smallest first.
 */
const UNITS = [
	{ value: "s", size: 1_000, label: "seconds" },
	{ value: "m", size: 60_000, label: "minutes" },
	{ value: "h", size: 3_600_000, label: "hours" },
	{ value: "d", size: 86_400_000, label: "days" }
] as const;

/**
 * A delay in its largest whole unit, such as "7 days" or "1 minute".
 */
export function spell(delay: number): string {
	const unit = [...UNITS].reverse().find(entry => delay % entry.size === 0) ?? UNITS[0];
	const amount = delay / unit.size;

	return `${amount} ${amount === 1 ? unit.label.slice(0, -1) : unit.label}`;
}

type Unit = (typeof UNITS)[number];

/**
 * The longest delay a timer can wait, in milliseconds.
 */
const MAXIMUM = 2_147_483_647;

/**
 * The unit choice that leaves the delay unset.
 */
const OFF = "off";

/**
 * An optional delay in milliseconds, as an amount and a unit. The first unit, such as "Don't
 * delete", turns it off. An amount out of range says so and keeps the saved value.
 */
export function DelayInput({
	label,
	value,
	offLabel,
	minimum = 1_000,
	maximum = MAXIMUM,
	onChange
}: {
	readonly label: string;
	readonly value: number | null;
	/** The choice that leaves it unset. Without one, a delay is required. */
	readonly offLabel?: string;
	/** The shortest delay allowed, in milliseconds. 0 means right away. */
	readonly minimum?: number;
	/** The longest delay allowed, in milliseconds. */
	readonly maximum?: number;
	readonly onChange: (value: number | null) => void;
}) {
	const [chosen, setChosen] = useState<Unit | null>(null);
	const [text, setText] = useState<string | null>(null);
	const [error, setError] = useState("");
	// While the menu is open or fading out, the amount box keeps its place, so the menu, which is
	// anchored to the unit picker, doesn't jump with it.
	const [heldAmount, setHeldAmount] = useState<boolean | null>(null);
	const showsAmount = heldAmount ?? value !== null;
	const unit =
		chosen ??
		(value === null
			? UNITS[1]
			: value === 0
				? UNITS[0]
				: ([...UNITS].reverse().find(entry => value % entry.size === 0) ?? UNITS[0]));
	const shown = text ?? (value === null ? "" : String(value / unit.size));

	const apply = (amount: number, next: Unit) => {
		const delay = Math.round(amount * next.size);

		if (!Number.isFinite(delay) || delay < minimum || delay > maximum) {
			setError(
				`Choose between ${minimum === 0 ? "0 seconds" : spell(minimum)} and ${maximum === MAXIMUM ? "24 days" : spell(maximum)}.`
			);
			return;
		}

		setText(null);
		setError("");
		onChange(delay);
	};

	return (
		<div className="grid gap-1.5">
			<div className="flex items-center gap-2">
				<div
					inert={!showsAmount}
					className={cn(
						"overflow-hidden transition-[width,opacity,margin] duration-200 ease-out-quint",
						showsAmount ? "w-24 opacity-100" : "-mr-2 w-0 opacity-0"
					)}
				>
					<input
						type="number"
						inputMode="decimal"
						min={0}
						step="any"
						aria-label={`${label} amount`}
						aria-invalid={error ? true : undefined}
						value={shown}
						className="h-10 w-24 rounded-sm bg-secondary px-3 text-[15.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:ring-2 aria-invalid:ring-destructive"
						onChange={event => {
							setText(event.target.value);
							setError("");
						}}
						onBlur={() => text !== null && apply(Number(text), unit)}
						onKeyDown={event => {
							if (event.key !== "Enter" || text === null) return;

							event.preventDefault();
							apply(Number(text), unit);
						}}
					/>
				</div>
				<Select
					value={value === null ? OFF : unit.value}
					onOpenChange={isOpen => isOpen && setHeldAmount(value !== null)}
					onValueChange={choice => {
						setText(null);
						setError("");

						if (choice === OFF) return onChange(null);

						const next = UNITS.find(entry => entry.value === choice)!;
						const amount = value === null ? 5 : value / unit.size;

						setChosen(next);
						onChange(
							Math.min(
								maximum,
								Math.max(minimum, Math.round(amount * next.size))
							)
						);
					}}
				>
					<SelectTrigger
						aria-label={value === null ? label : `${label} unit`}
						className="h-10! min-w-28 rounded-sm sm:min-w-36 border-0 bg-secondary text-[15.5px] dark:bg-secondary dark:hover:bg-control-hover"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<OnClosed onClosed={() => setHeldAmount(null)} />
						{offLabel ? (
							<SelectItem value={OFF} className="text-[15.5px]">
								{offLabel}
							</SelectItem>
						) : null}
						{UNITS.map(entry => (
							<SelectItem
								key={entry.value}
								value={entry.value}
								className="text-[15.5px]"
							>
								{entry.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			{error ? (
				<p
					role="alert"
					className="text-[15px] text-destructive duration-150 animate-in fade-in"
				>
					{error}
				</p>
			) : null}
		</div>
	);
}

/**
 * Calls onClosed when the menu it sits in has finished closing, after its exit animation. Radix
 * also renders the menu's items off-page while it's closed, so only a copy that was on the page
 * counts.
 */
function OnClosed({ onClosed }: { readonly onClosed: () => void }) {
	const latest = useRef(onClosed);
	const marker = useRef<HTMLSpanElement>(null);

	useEffect(() => {
		latest.current = onClosed;
	});
	useEffect(() => {
		const isOnPage = marker.current?.isConnected === true;

		return () => {
			if (isOnPage) latest.current();
		};
	}, []);

	return <span ref={marker} hidden />;
}

/**
 * Typed values as chips, with a box after them to add another: prefixes, aliases, and the like.
 * Enter adds what's typed; a value that doesn't fit says why under the chips and stays typed.
 */
export function TextChips({
	label,
	value,
	placeholder,
	maximum = Infinity,
	disabled = false,
	isList = false,
	check,
	onChange
}: {
	/** What the list is called, for screen readers. */
	readonly label: string;
	readonly value: readonly string[];
	readonly placeholder: string;
	readonly maximum?: number;
	readonly disabled?: boolean;
	/** Lays out a long list: the box full width on top, the chips in a scrolling area under it. */
	readonly isList?: boolean;
	/** Why a typed value can't be added, or null when it can. Duplicates are refused already. */
	readonly check?: (entry: string) => string | null;
	readonly onChange: (value: string[]) => void;
}) {
	const errorId = useId();
	const [text, setText] = useState("");
	const [error, setError] = useState("");
	const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
	const isFull = value.length >= maximum;

	const add = () => {
		const entry = text.trim();

		if (!entry) return;

		const problem = value.includes(entry)
			? `${entry} is already in the list.`
			: (check?.(entry) ?? null);

		if (problem) {
			setError(problem);
			return;
		}

		onChange([...value, entry]);
		setText("");
		setError("");
	};

	return (
		<div role="group" aria-label={label}>
			<div className={cn("flex flex-wrap items-center gap-2", isList && "grid gap-2.5")}>
				{isFull ? null : (
					<input
						aria-label={`Add to ${label.toLowerCase()}`}
						aria-describedby={error ? errorId : undefined}
						aria-invalid={error ? true : undefined}
						placeholder={placeholder}
						autoComplete="off"
						spellCheck={false}
						disabled={disabled}
						value={text}
						className={cn(
							"h-9 w-40 rounded-sm bg-secondary/60 px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring aria-invalid:ring-2 aria-invalid:ring-destructive disabled:opacity-50",
							isList && "h-10 w-full bg-secondary"
						)}
						onChange={event => {
							setText(event.target.value);
							setError("");
						}}
						onBlur={add}
						onKeyDown={event => {
							if (event.key !== "Enter") return;

							event.preventDefault();
							add();
						}}
					/>
				)}
				<ChipBox isList={isList} isEmpty={!value.length}>
					{value.map(entry => (
						<span
							key={entry}
							className={cn(
								"inline-flex min-h-9 max-w-full min-w-0 items-center gap-1.5 rounded-sm bg-secondary py-1 pr-1 pl-3 text-[15.5px] font-medium duration-150 animate-in fade-in zoom-in-95",
								leaving.has(entry) &&
									"animate-out fade-out zoom-out-95 fill-mode-forwards"
							)}
							onAnimationEnd={() => {
								if (!leaving.has(entry)) return;

								setLeaving(
									current =>
										new Set(
											[...current].filter(other => other !== entry)
										)
								);
								onChange(value.filter(other => other !== entry));
							}}
						>
							<span className="min-w-0 [overflow-wrap:anywhere] whitespace-pre-wrap">
								{entry}
							</span>
							<button
								type="button"
								aria-label={`Remove ${entry}`}
								disabled={disabled || leaving.has(entry)}
								className="grid size-7 shrink-0 place-items-center rounded-sm pointer-coarse:size-9 text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none"
								onClick={() =>
									setLeaving(current => new Set(current).add(entry))
								}
							>
								<X className="size-4" />
							</button>
						</span>
					))}
				</ChipBox>
			</div>
			{error ? (
				<p
					id={errorId}
					role="alert"
					className="mt-2 text-[15px] text-destructive duration-150 animate-in fade-in"
				>
					{error}
				</p>
			) : null}
		</div>
	);
}

/**
 * Holds the chips: inline beside the box, or for a long list, in an area of its own that scrolls.
 */
function ChipBox({
	isList,
	isEmpty,
	children
}: {
	readonly isList: boolean;
	readonly isEmpty: boolean;
	readonly children: ReactNode;
}) {
	if (!isList) return children;
	if (isEmpty) return null;

	return (
		<div className="flex max-h-64 flex-wrap content-start gap-2 overflow-y-auto rounded-md bg-background/40 p-2.5 [scrollbar-color:var(--color-secondary)_transparent] [scrollbar-width:thin]">
			{children}
		</div>
	);
}
