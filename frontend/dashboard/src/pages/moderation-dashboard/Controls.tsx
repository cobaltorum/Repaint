import { LoaderCircle } from "lucide-react";
import { RadioGroup as RadioGroupPrimitive } from "radix-ui";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import { readRecordId } from "@/lib/ModerationDashboard";
import { cn } from "@/lib/Utils";

export { Select } from "@/pages/commands/editor/Fields";

/** A text box's look. */
export const INPUT =
	"h-10 w-full rounded-sm bg-secondary px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring aria-invalid:ring-2 aria-invalid:ring-destructive disabled:opacity-50";

/** A text area's look. */
export const TEXTAREA =
	"min-h-24 w-full resize-y rounded-sm bg-secondary px-3 py-2.5 text-[15.5px] leading-6 outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring aria-invalid:ring-2 aria-invalid:ring-destructive";

/** A row of filters: side by side, or two to a line on phones, with an odd one filling the last. */
export const FILTERS =
	"mb-3 flex flex-wrap items-center gap-2 max-sm:grid max-sm:grid-cols-2 max-sm:[&>*]:w-full max-sm:[&>*]:min-w-0 max-sm:[&>*:last-child:nth-child(odd)]:col-span-2 max-sm:[&>*:nth-child(odd):has(+div)]:col-span-2";

/** How long a dialog takes to close, in milliseconds. It matches the dialog's animation. */
const CLOSE_MS = 200;

const ModalCloseContext = createContext<() => void>(() => undefined);

/**
 * A dialog that opens when it's shown and tells its owner once it has closed, so the owner can
 * stop showing it. Its own footer goes in the children, with {@link ModalFooter}.
 */
export function Modal({
	title,
	description,
	size = "md",
	onClose,
	children
}: {
	readonly title: string;
	readonly description?: ReactNode;
	/** A small question, or a large view of a case or record. */
	readonly size?: "md" | "lg";
	readonly onClose: () => void;
	readonly children: ReactNode;
}) {
	const [isOpen, setOpen] = useState(true);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const onCloseRef = useRef(onClose);

	onCloseRef.current = onClose;
	useEffect(() => () => clearTimeout(timer.current), []);

	const close = () => {
		if (!isOpen) return;

		setOpen(false);
		// The dialog animates out before its owner stops showing it.
		timer.current = setTimeout(() => onCloseRef.current(), CLOSE_MS);
	};

	return (
		<ModalCloseContext.Provider value={close}>
			<Dialog open={isOpen} onOpenChange={open => !open && close()}>
				<DialogContent
					className={cn(
						"flex max-h-[calc(100dvh-min(4rem,8dvh))] flex-col gap-0 overflow-hidden rounded-lg border-0 bg-background p-0 shadow-sheet",
						size === "lg" ? "sm:max-w-4xl" : "sm:max-w-xl"
					)}
					onOpenAutoFocus={event => event.preventDefault()}
				>
					<DialogHeader className="gap-1 px-6 pt-6 pb-4 text-left max-sm:px-4 max-sm:pt-5">
						<DialogTitle className="pr-8 text-2xl font-bold tracking-tight">
							{title}
						</DialogTitle>
						<DialogDescription
							className={description ? "text-[15.5px]" : "sr-only"}
						>
							{description ?? title}
						</DialogDescription>
					</DialogHeader>
					{/* A sticky footer stops at the scroll area's padding, so the body gives it none. */}
					<div className="grid min-h-0 content-start gap-4 grid-cols-[minmax(0,1fr)] overflow-y-auto px-6 pb-6 max-sm:px-4 has-[>[data-modal-footer]]:pb-0">
						{children}
					</div>
				</DialogContent>
			</Dialog>
		</ModalCloseContext.Provider>
	);
}

/**
 * Closes the dialog it's in.
 *
 * @returns The function that closes it.
 */
export function useModalClose(): () => void {
	return useContext(ModalCloseContext);
}

/**
 * A dialog's buttons, kept in view at its foot.
 */
export function ModalFooter({ children }: { readonly children: ReactNode }) {
	return (
		<div
			data-modal-footer
			className="sticky bottom-0 -mx-6 flex flex-wrap items-center justify-end gap-3 border-t border-border bg-background px-6 py-4 max-sm:-mx-4 max-sm:gap-2 max-sm:px-4 max-sm:py-3"
		>
			{children}
		</div>
	);
}

/**
 * Closes the dialog without doing anything.
 */
export function ModalCancel({ label = "Cancel" }: { readonly label?: string }) {
	const close = useModalClose();

	return (
		<Button variant="secondary" className="rounded-md" onClick={close}>
			{label}
		</Button>
	);
}

/**
 * A field with its name over it.
 */
export function Field({
	label,
	hint,
	children,
	className
}: {
	readonly label: string;
	readonly hint?: ReactNode;
	readonly children: ReactNode;
	readonly className?: string;
}) {
	return (
		<label className={cn("grid content-start gap-1.5", className)}>
			<span className="text-[15.5px] font-semibold">{label}</span>
			{children}
			{hint ? <span className="text-[14.5px] text-muted-foreground">{hint}</span> : null}
		</label>
	);
}

/**
 * A group on a page: its name, a count beside it, and an action at its right.
 */
export function Section({
	title,
	counter,
	action,
	isName = false,
	children
}: {
	readonly title: string;
	readonly counter?: ReactNode;
	/** Whether the title is someone's name, shown as written rather than as a label. */
	readonly isName?: boolean;
	readonly action?: ReactNode;
	readonly children: ReactNode;
}) {
	return (
		<section className="mb-8 duration-200 animate-in fade-in">
			<header className="mb-2.5 ml-1 flex min-h-10 flex-wrap items-center gap-x-3 gap-y-2">
				<h2
					className={
						isName
							? "min-w-0 text-[22px] font-bold wrap-anywhere"
							: "text-[17px] font-bold tracking-[-0.01em] text-muted-foreground"
					}
				>
					{title}
				</h2>
				{counter ? <span className="text-[15px] text-subtle">{counter}</span> : null}
				{action ? (
					<div className="ml-auto flex flex-wrap gap-2 max-sm:has-[[role=combobox]]:w-full">
						{action}
					</div>
				) : null}
			</header>
			<div className="grid grid-cols-[minmax(0,1fr)] gap-2">{children}</div>
		</section>
	);
}

/**
 * A few choices side by side, one picked.
 */
export function Segmented<Value extends string>({
	label,
	value,
	options,
	onChange
}: {
	readonly label: string;
	readonly value: Value;
	readonly options: readonly { readonly value: Value; readonly label: string }[];
	readonly onChange: (value: Value) => void;
}) {
	return (
		<RadioGroupPrimitive.Root
			aria-label={label}
			orientation="horizontal"
			value={value}
			className="inline-flex flex-wrap gap-1 rounded-md bg-card p-1"
			onValueChange={next => onChange(next as Value)}
		>
			{options.map(option => (
				<RadioGroupPrimitive.Item
					key={option.value}
					value={option.value}
					className="h-9 rounded-md px-3.5 text-[15px] font-medium text-muted-foreground transition-colors duration-150 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=checked]:bg-secondary data-[state=checked]:text-foreground"
				>
					{option.label}
				</RadioGroupPrimitive.Item>
			))}
		</RadioGroupPrimitive.Root>
	);
}

/**
 * A row in a list: an optional badge, a title with details under it, and a time or action at its
 * right. It's a button when it opens something.
 */
export function ListRow({
	badge,
	title,
	details,
	aside,
	onOpen,
	className
}: {
	readonly badge?: ReactNode;
	readonly title: ReactNode;
	readonly details?: ReactNode;
	readonly aside?: ReactNode;
	readonly onOpen?: () => void;
	readonly className?: string;
}) {
	const content = (
		<>
			{badge === undefined ? null : (
				<span className="grid h-9 w-[68px] shrink-0 place-items-center rounded-md bg-secondary px-2 text-[14.5px] font-bold tabular-nums">
					{badge}
				</span>
			)}
			<span className="grid min-w-0 flex-1 gap-0.5">
				<strong className="text-[16.5px] font-semibold wrap-anywhere sm:truncate">
					{title}
				</strong>
				{details ? (
					<span className="text-[15px] wrap-anywhere text-muted-foreground">
						{details}
					</span>
				) : null}
			</span>
			{aside ? (
				<span className="shrink-0 text-[14.5px] text-subtle max-sm:basis-full">
					{aside}
				</span>
			) : null}
		</>
	);
	const look = cn(
		"flex w-full items-center gap-x-4 gap-y-1.5 rounded-lg bg-card px-5 py-3.5 duration-200 max-sm:flex-wrap max-sm:px-4 animate-in fade-in fill-mode-backwards text-left",
		className
	);

	return onOpen ? (
		<button
			type="button"
			className={cn(
				look,
				"transition-colors duration-150 hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
			)}
			onClick={onOpen}
		>
			{content}
		</button>
	) : (
		<div className={look}>{content}</div>
	);
}

/**
 * A quiet line where a list has nothing in it.
 */
export function Empty({ children }: { readonly children: ReactNode }) {
	return (
		<p className="rounded-lg bg-card px-5 py-4 text-[15.5px] text-muted-foreground duration-200 animate-in fade-in">
			{children}
		</p>
	);
}

/**
 * Rows standing in for a list until its first read comes back.
 */
export function ListSkeleton() {
	return [0, 1, 2, 3].map(row => <Skeleton key={row} className="h-[68px] rounded-lg bg-card" />);
}

/**
 * Why something couldn't be read or done.
 */
export function Notice({
	children,
	action
}: {
	readonly children: ReactNode;
	readonly action?: ReactNode;
}) {
	return (
		<div
			role="alert"
			className="flex items-center gap-4 rounded-lg bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in"
		>
			<span className="flex-1">{children}</span>
			{action}
		</div>
	);
}

/**
 * Previous and next page buttons, with where the list is.
 */
export function Pager({
	page,
	pageSize,
	total,
	onPage
}: {
	readonly page: number;
	readonly pageSize: number;
	readonly total: number;
	readonly onPage: (page: number) => void;
}) {
	const pages = Math.max(1, Math.ceil(total / pageSize));

	if (pages <= 1) return null;

	return (
		<nav aria-label="Pages" className="mt-1 flex items-center justify-end gap-3">
			<span className="text-[15px] text-muted-foreground">
				Page {page} of {pages.toLocaleString()}
			</span>
			<Button
				variant="secondary"
				className="rounded-md"
				disabled={page <= 1}
				onClick={() => onPage(page - 1)}
			>
				Previous
			</Button>
			<Button
				variant="secondary"
				className="rounded-md"
				disabled={page >= pages}
				onClick={() => onPage(page + 1)}
			>
				Next
			</Button>
		</nav>
	);
}

/**
 * A button's label that turns into a spinner while it works, keeping its width so nothing beside
 * it moves.
 */
export function BusyLabel({
	isBusy,
	children
}: {
	readonly isBusy: boolean;
	readonly children: ReactNode;
}) {
	return (
		<span className="relative inline-flex items-center justify-center">
			<span className={isBusy ? "invisible" : undefined}>{children}</span>
			{isBusy ? (
				<LoaderCircle aria-hidden="true" className="absolute size-4 animate-spin" />
			) : null}
		</span>
	);
}

/**
 * Folds a notice or error open when it appears and shut when it goes, keeping what it said while it
 * folds away. Shut, it leaves nothing behind, so it takes no gap in a grid.
 */
export function Fold({ children }: { readonly children: ReactNode }) {
	const isOpen = Boolean(children);
	const last = useRef<ReactNode>(children);
	const [isMounted, setMounted] = useState(isOpen);

	if (isOpen) last.current = children;
	if (isOpen && !isMounted) setMounted(true);
	if (!isMounted) return null;

	return (
		<div
			inert={!isOpen}
			onTransitionEnd={event => {
				if (!isOpen && event.target === event.currentTarget) setMounted(false);
			}}
			className={cn(
				"grid transition-[grid-template-rows,opacity] duration-200 ease-out-quint starting:grid-rows-[0fr] starting:opacity-0 motion-reduce:transition-none",
				isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
			)}
		>
			<div className="min-h-0 overflow-hidden">{last.current}</div>
		</div>
	);
}

/**
 * Filters a list by a member's ID or mention, applied on Enter or on leaving the field.
 */
export function IdFilter({
	label,
	placeholder,
	value,
	onChange
}: {
	/** What the field is called to a screen reader. */
	readonly label: string;
	readonly placeholder: string;
	/** The ID the list is filtered by now. */
	readonly value: string | undefined;
	/** Applies a changed ID, or none. */
	readonly onChange: (id: string | undefined) => void;
}) {
	const [text, setText] = useState(value ?? "");
	const id = text.replace(/[<@!>\s]/g, "");
	const isValid = id === "" || /^\d{17,20}$/.test(id);

	useEffect(() => setText(value ?? ""), [value]);

	return (
		<input
			type="text"
			inputMode="numeric"
			aria-label={label}
			aria-invalid={!isValid}
			placeholder={placeholder}
			value={text}
			className={cn(INPUT, "sm:w-56")}
			onChange={event => setText(event.target.value)}
			onBlur={() => {
				if (isValid) onChange(id || undefined);
			}}
			onKeyDown={event => {
				if (event.key === "Enter" && isValid) onChange(id || undefined);
			}}
		/>
	);
}

/**
 * Filters a list by the days things happened on.
 */
export function DateRange({
	label = "From",
	from,
	to,
	onChange
}: {
	/** What the first day is called. */
	readonly label?: string;
	/** The first day, such as "2026-01-31". */
	readonly from: string | undefined;
	readonly to: string | undefined;
	readonly onChange: (changes: { from?: string | undefined; to?: string | undefined }) => void;
}) {
	const look =
		"flex items-center gap-2 text-[15px] text-muted-foreground max-sm:grid max-sm:min-w-0 max-sm:gap-1";
	const input = cn(INPUT, "w-auto min-w-0 text-foreground [color-scheme:dark] max-sm:w-full");

	return (
		<div className="flex flex-wrap items-center gap-2 max-sm:col-span-2 max-sm:grid max-sm:grid-cols-2">
			<label className={look}>
				<span>{label}</span>
				<input
					type="date"
					value={from ?? ""}
					className={input}
					onChange={event => onChange({ from: event.target.value || undefined })}
				/>
			</label>
			<label className={look}>
				<span className="max-sm:first-letter:uppercase max-sm:block">to</span>
				<input
					type="date"
					value={to ?? ""}
					className={input}
					onChange={event => onChange({ to: event.target.value || undefined })}
				/>
			</label>
		</div>
	);
}

/**
 * Filters a list by a record's ID, such as an infraction's, with or without its #, applied on
 * Enter or on leaving the field.
 */
export function RecordIdFilter({
	label,
	placeholder,
	value,
	onChange
}: {
	/** What the field is called to a screen reader. */
	readonly label: string;
	readonly placeholder: string;
	/** The ID the list is filtered by now. */
	readonly value: number | undefined;
	/** Applies a changed ID, or none. */
	readonly onChange: (id: number | undefined) => void;
}) {
	const [text, setText] = useState(value?.toString() ?? "");
	const trimmed = text.replace(/[#\s]/g, "");
	const id = trimmed === "" ? undefined : readRecordId(trimmed);
	const isValid = trimmed === "" || id !== undefined;

	useEffect(() => setText(value?.toString() ?? ""), [value]);

	return (
		<input
			type="text"
			inputMode="numeric"
			aria-label={label}
			aria-invalid={!isValid}
			placeholder={placeholder}
			value={text}
			className={cn(INPUT, "sm:w-56")}
			onChange={event => setText(event.target.value)}
			onBlur={() => {
				if (isValid) onChange(id);
			}}
			onKeyDown={event => {
				if (event.key === "Enter" && isValid) onChange(id);
			}}
		/>
	);
}
