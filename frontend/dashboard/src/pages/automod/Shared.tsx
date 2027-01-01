import type { DictionaryType, ModerationJoinProtection } from "@repaint/rules";
import { ArrowUp, Pencil, Trash2, type LucideIcon } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";

import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { cn } from "@/lib/Utils";
import { LeavingRow } from "@/pages/commands/CustomCommands";

/** The ways to hide a word that matching can see through. */
type DisguiseSettings = Pick<
	ModerationJoinProtection,
	"confusables" | "hidden_characters" | "leetspeak" | "spaced_letters"
>;

/**
 * A setting inside a box: its name and description, and its control at the end of the row.
 */
export function Row({
	title,
	description,
	children
}: {
	readonly title: string;
	readonly description?: ReactNode;
	readonly children: ReactNode;
}) {
	return (
		<div className="flex min-w-0 items-center gap-x-5 gap-y-3 max-sm:flex-wrap">
			{/* On phones a wide control drops under the text. */}
			<span className="grid min-w-0 flex-1 gap-0.5 max-sm:basis-44">
				<span className="text-[15.5px] font-semibold">{title}</span>
				{description ? (
					<span className="text-[14.5px] text-muted-foreground">{description}</span>
				) : null}
			</span>
			<div className="flex max-w-full shrink-0 items-center gap-2">{children}</div>
		</div>
	);
}

/**
 * The disguises text can be read through, with what each one does.
 */
const DISGUISES: readonly {
	readonly key: keyof DisguiseSettings;
	readonly title: string;
	readonly description: string;
}[] = [
	{
		key: "confusables",
		title: "Look-alike letters",
		description:
			"Also read letters from other alphabets that look like Latin ones, such as Cyrillic а, and styled or full-width letters. Text written wholly in another alphabet is left alone."
	},
	{
		key: "hidden_characters",
		title: "Hidden characters",
		description:
			"Also read past invisible characters, such as zero-width spaces, and marks stacked over letters."
	},
	{
		key: "leetspeak",
		title: "Leetspeak",
		description:
			"Also read 0 as o, 1 and ! as i, 3 as e, 4 and @ as a, 5 and $ as s, and 7 as t, in words that have a letter."
	},
	{
		key: "spaced_letters",
		title: "Spaced-out letters",
		description:
			"Also read three or more single letters in a row, such as f r e e, as one word, and words split by punctuation, such as s.p.a.m. Patterns don't see the punctuation kind."
	}
];

/**
 * A switch for each disguise text can be read through. Text is always matched as written too.
 */
export function DisguiseRows({
	value,
	onChange
}: {
	readonly value: DisguiseSettings;
	readonly onChange: (key: keyof DisguiseSettings, checked: boolean) => void;
}) {
	return (
		<>
			{DISGUISES.map(disguise => (
				<Row
					key={disguise.key}
					title={disguise.title}
					description={disguise.description}
				>
					<Switch
						checked={value[disguise.key]}
						aria-label={disguise.title}
						onCheckedChange={checked => onChange(disguise.key, checked)}
					/>
				</Row>
			))}
		</>
	);
}

/**
 * The server's dictionaries of one type, to pick from.
 */
export function useDictionaries(type: DictionaryType) {
	const { draft } = useDraft();

	return draft.dictionaries
		.filter(dictionary => dictionary.type === type)
		.map(dictionary => ({ id: dictionary.id, name: dictionary.name }));
}

/**
 * One item of a list, such as a rule or a channel group: opening it edits it in a dialog, and
 * removing it folds it away.
 */
export function ItemRow({
	icon: Icon,
	title,
	summary,
	isNew,
	isLeaving,
	isDimmed = false,
	canRemove = true,
	canEdit = true,
	control,
	onMoveUp,
	onEdit,
	onRemove,
	onGone,
	children
}: {
	readonly icon: LucideIcon;
	readonly title: string;
	readonly summary: ReactNode;
	readonly isNew: boolean;
	readonly isLeaving: boolean;
	/** Whether it's turned off, so it reads as quieter. */
	readonly isDimmed?: boolean;
	readonly canRemove?: boolean;
	/** Whether it has settings to open. */
	readonly canEdit?: boolean;
	/** Moves it one place earlier, for lists whose order matters. Null keeps the space, for the first. */
	readonly onMoveUp?: (() => void) | null;
	/** Something at the end of the row, such as a switch. */
	readonly control?: ReactNode;
	readonly onEdit: () => void;
	readonly onRemove: () => void;
	readonly onGone: () => void;
	/** What hangs below it, such as a step's branches, folding away with it. */
	readonly children?: ReactNode;
}) {
	return (
		<LeavingRow isNew={isNew} fadesIn={false} isLeaving={isLeaving} onGone={onGone}>
			<div className="flex flex-col gap-2">
				<div className="flex items-center gap-3 rounded-lg bg-card py-3 pr-3 pl-5 max-sm:gap-2.5 max-sm:pl-4">
					<Icon
						aria-hidden="true"
						className={cn(
							"size-5 shrink-0 transition-colors max-sm:hidden",
							isDimmed ? "text-subtle" : "text-white"
						)}
					/>
					<button
						type="button"
						disabled={!canEdit}
						className="grid min-w-0 flex-1 gap-0.5 rounded-md py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
						onClick={onEdit}
					>
						<span
							className={cn(
								"line-clamp-2 text-lg font-semibold tracking-[-0.01em] break-words transition-colors sm:line-clamp-1 max-sm:leading-snug",
								isDimmed && "text-muted-foreground"
							)}
						>
							{title}
						</span>
						<span className="line-clamp-2 text-[15px] break-words text-muted-foreground sm:line-clamp-1">
							{summary}
						</span>
					</button>
					{control}
					{onMoveUp === null ? (
						<span aria-hidden="true" className="size-9 shrink-0 max-sm:hidden" />
					) : onMoveUp ? (
						<button
							type="button"
							aria-label={`Move ${title} up`}
							title="Move up"
							className="grid size-9 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground"
							onClick={onMoveUp}
						>
							<ArrowUp className="size-[18px]" />
						</button>
					) : null}
					{canEdit ? (
						<button
							type="button"
							aria-label={`Edit ${title}`}
							title="Edit"
							// The text opens it too, and phones need the width.
							className="grid size-9 max-sm:hidden place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground"
							onClick={onEdit}
						>
							<Pencil className="size-[18px]" />
						</button>
					) : null}
					{/* Its space opens before it pops in, and it pops out before its space closes. */}
					<span
						inert={!canRemove}
						className={cn(
							"shrink-0 overflow-hidden transition-[width,margin] duration-200 ease-out-quint",
							canRemove ? "w-9" : "-ml-3 w-0 delay-100"
						)}
					>
						<span
							className={cn(
								"block transition-[opacity,scale] ease-out-quint",
								canRemove
									? "scale-100 opacity-100 delay-150 duration-200"
									: "scale-75 opacity-0 duration-100"
							)}
						>
							<button
								type="button"
								aria-label={`Remove ${title}`}
								title="Remove"
								disabled={isLeaving}
								className="grid size-9 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none"
								onClick={onRemove}
							>
								<Trash2 className="size-[18px]" />
							</button>
						</span>
					</span>
				</div>
				{children}
			</div>
		</LeavingRow>
	);
}

/**
 * A dialog that edits one item. Its problem shows by the buttons, and saving waits until it's fixed.
 */
export function EditorDialog({
	open,
	onOpenChange,
	icon: Icon,
	title,
	description,
	error,
	summary,
	saveLabel,
	size = "md",
	onSave,
	onKeyDown,
	children
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly icon: LucideIcon;
	readonly title: string;
	readonly description: ReactNode;
	readonly error: string;
	/** What it does, shown by the buttons while there's no problem. */
	readonly summary?: ReactNode;
	readonly saveLabel: string;
	readonly size?: "md" | "lg";
	readonly onSave: () => void;
	readonly onKeyDown?: (event: KeyboardEvent) => void;
	readonly children: ReactNode;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className={cn(
					"max-h-[calc(100dvh-min(4rem,8dvh))] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-lg border-0 bg-background p-0 shadow-sheet",
					size === "lg" ? "sm:max-w-3xl" : "sm:max-w-2xl"
				)}
				onOpenAutoFocus={event => event.preventDefault()}
				onKeyDown={onKeyDown}
			>
				<DialogHeader className="gap-1 px-6 pt-6 max-sm:px-4 max-sm:pt-5 pb-5 text-left max-sm:px-4 max-sm:pt-5 max-sm:pb-4">
					<DialogTitle className="flex items-center gap-2.5 pr-6 text-2xl font-bold tracking-tight">
						<Icon aria-hidden="true" className="size-6 shrink-0 text-white" />
						{title}
					</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						{description}
					</DialogDescription>
				</DialogHeader>

				<div className="grid min-h-0 grid-cols-[minmax(0,1fr)] content-start gap-3 overflow-y-auto px-6 pb-6 max-sm:px-4">
					{children}
				</div>

				<div className="flex items-center gap-4 border-t border-border px-6 py-4 max-sm:flex-wrap max-sm:justify-end max-sm:gap-x-2.5 max-sm:gap-y-3 max-sm:px-4 max-sm:py-3">
					<p
						role={error ? "alert" : undefined}
						className={cn(
							"min-w-0 flex-1 text-[15px] first-letter:uppercase max-sm:basis-full max-sm:empty:hidden",
							error ? "text-destructive" : "text-muted-foreground"
						)}
					>
						{error || summary}
					</p>
					<DialogClose asChild>
						<Button variant="secondary" className="rounded-md">
							Cancel
						</Button>
					</DialogClose>
					<Button className="rounded-md" onClick={onSave}>
						{saveLabel}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * One part of an editor dialog, under its heading, such as a rule's "When" or "Then".
 */
export function DialogPart({
	title,
	aside,
	children
}: {
	readonly title: string;
	readonly aside?: ReactNode;
	readonly children: ReactNode;
}) {
	return (
		<section className="mt-3 grid grid-cols-[minmax(0,1fr)] gap-2.5">
			<div className="flex min-h-10 items-center justify-between gap-4">
				<h3 className="ml-1 text-[17px] font-bold tracking-[-0.01em] text-muted-foreground">
					{title}
				</h3>
				{aside}
			</div>
			{children}
		</section>
	);
}
