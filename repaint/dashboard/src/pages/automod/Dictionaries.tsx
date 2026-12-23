import { useServerFn } from "@tanstack/react-start";
import type { Dictionary, DictionaryType } from "@repaint/config";
import {
	MAX_DICTIONARIES,
	MAX_DICTIONARY_ENTRIES,
	getDictionaryUses
} from "@repaint/config/dictionaries";
import { BookOpen, Globe, Plus, Regex, Type, type LucideIcon } from "lucide-react";
import { useState } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import { useDraft } from "@/lib/Draft";
import { useRowKeys } from "@/lib/Rows";
import { TextChips } from "@/components/settings/Inputs";
import { Labeled } from "@/pages/moderation/Shared";
import { checkPatterns } from "@/server/Settings";
import { EditorDialog, ItemRow } from "./Shared";

/**
 * What each kind of dictionary holds, as admins read it.
 */
export const DICTIONARY_TYPES: Readonly<
	Record<
		DictionaryType,
		{
			readonly label: string;
			readonly icon: LucideIcon;
			readonly one: string;
			readonly many: string;
			readonly help: string;
			readonly maxLength: number;
		}
	>
> = {
	Words: {
		label: "Words",
		icon: Type,
		one: "word",
		many: "words",
		help: "One word or phrase per line.",
		maxLength: 256
	},
	Patterns: {
		label: "Patterns",
		icon: Regex,
		one: "pattern",
		many: "patterns",
		help: "One regular expression per line. Spaces count, so they're kept as typed.",
		maxLength: 260
	},
	Domains: {
		label: "Domains",
		icon: Globe,
		one: "domain",
		many: "domains",
		help: "One domain per line, such as example.com.",
		maxLength: 253
	}
};

/**
 * Counts a dictionary's entries, such as "3 words".
 */
function countEntries(type: DictionaryType, amount: number): string {
	const kind = DICTIONARY_TYPES[type];

	return `${amount.toLocaleString("en")} ${amount === 1 ? kind.one : kind.many}`;
}

/**
 * Auto Moderation › Dictionaries: the server's lists, and what uses each one.
 */
export function Dictionaries() {
	const { draft, update } = useDraft();
	const dictionaries = draft.dictionaries;
	const uses = getDictionaryUses(draft);
	const rows = useRowKeys(dictionaries.length);
	const [leaving, setLeaving] = useState<number | null>(null);
	const [editing, setEditing] = useState<number | DictionaryType | null>(null);
	const [isOpen, setOpen] = useState(false);
	const [blocked, setBlocked] = useState<{ name: string; users: string[] } | null>(null);
	const usersOf = (id: string) => [
		...new Set(uses.filter(use => use.ids.includes(id)).map(use => use.user))
	];
	const open = (target: number | DictionaryType) => {
		setEditing(target);
		setOpen(true);
	};

	return (
		<>
			<SubpageHeader title="Dictionaries">
				<p className="text-[17px] text-muted-foreground">
					Lists of words, patterns and domains. A dictionary only holds entries: each
					rule that uses one decides what happens when an entry matches.
				</p>
			</SubpageHeader>

			<SettingSection label="Your dictionaries">
				<Reveal isOpen={dictionaries.length === (leaving === null ? 0 : 1)} gap={8}>
					<p className="rounded-[10px] bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
						No dictionaries yet. Make one to give rules and join protection a list
						to check against.
					</p>
				</Reveal>
				{dictionaries.map((dictionary, index) => {
					const key = rows.keys[index]!;
					const users = usersOf(dictionary.id);

					return (
						<ItemRow
							key={key}
							icon={DICTIONARY_TYPES[dictionary.type].icon}
							title={dictionary.name}
							summary={`${countEntries(dictionary.type, dictionary.entries.length)}, ${users.length ? `used by ${users.join(", ")}` : "not used yet"}`}
							isNew={rows.isNew(key)}
							isLeaving={leaving === key}
							onEdit={() => open(index)}
							onRemove={() =>
								users.length
									? setBlocked({ name: dictionary.name, users })
									: setLeaving(key)
							}
							onGone={() => {
								setLeaving(null);
								rows.remove(index);
								update(config => void config.dictionaries.splice(index, 1));
							}}
						/>
					);
				})}
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							variant="secondary"
							className="w-fit gap-2 rounded-[6px]"
							disabled={dictionaries.length >= MAX_DICTIONARIES}
						>
							<Plus aria-hidden="true" className="size-4" />
							New dictionary
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="start" className="min-w-52">
						{(Object.keys(DICTIONARY_TYPES) as DictionaryType[]).map(type => {
							const kind = DICTIONARY_TYPES[type];

							return (
								<DropdownMenuItem
									key={type}
									className="gap-2.5 py-2 text-[15px]"
									onSelect={() => open(type)}
								>
									<kind.icon aria-hidden="true" className="size-4" />
									{kind.label}
								</DropdownMenuItem>
							);
						})}
					</DropdownMenuContent>
				</DropdownMenu>
			</SettingSection>

			<DictionaryDialog
				open={isOpen}
				onOpenChange={setOpen}
				dictionary={
					typeof editing === "number" ? (dictionaries[editing] ?? null) : null
				}
				type={typeof editing === "string" ? editing : null}
				onSave={next => {
					if (typeof editing !== "number") rows.add();
					update(config => {
						if (typeof editing === "number") config.dictionaries[editing] = next;
						else config.dictionaries.push(next);
					});
				}}
			/>

			<Dialog
				open={blocked !== null}
				onOpenChange={isNowOpen => !isNowOpen && setBlocked(null)}
			>
				<DialogContent className="rounded-[10px] border-0 bg-background p-6 shadow-[0_24px_64px_rgb(0_0_0/0.5)] sm:max-w-md">
					<DialogHeader className="gap-1">
						<DialogTitle className="flex items-center gap-2.5 text-2xl font-bold tracking-tight">
							<BookOpen aria-hidden="true" className="size-6 text-white" />
							{blocked?.name} is in use
						</DialogTitle>
						<DialogDescription className="text-[15.5px]">
							Take it out of these first, so they don't point at a list that's
							gone:
						</DialogDescription>
					</DialogHeader>
					<ul className="grid gap-1.5 text-[15.5px]">
						{blocked?.users.map(user => (
							<li key={user} className="rounded-[6px] bg-card px-3.5 py-2.5">
								{user}
							</li>
						))}
					</ul>
					<div className="flex justify-end">
						<DialogClose asChild>
							<Button className="rounded-[6px]">Got it</Button>
						</DialogClose>
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}

/**
 * Makes or changes one dictionary: its name, and its entries one per line. A dictionary keeps its
 * kind, since rules choose it by what it holds.
 */
export function DictionaryDialog({
	open,
	onOpenChange,
	dictionary,
	type,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	/** The dictionary being changed, or null to make one. */
	readonly dictionary: Dictionary | null;
	/** What a new dictionary holds. */
	readonly type: DictionaryType | null;
	readonly onSave: (dictionary: Dictionary) => void;
}) {
	const { draft } = useDraft();
	const check = useServerFn(checkPatterns);
	const [wasOpen, setWasOpen] = useState(false);
	const [name, setName] = useState("");
	const [entries, setEntries] = useState<string[]>([]);
	const [error, setError] = useState("");
	const [isChecking, setChecking] = useState(false);
	const [kind, setKind] = useState<DictionaryType>("Words");

	// Each opening starts from the dictionary, or an empty one.
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			setName(dictionary?.name ?? "");
			setEntries([...(dictionary?.entries ?? [])]);
			setKind(dictionary?.type ?? type ?? "Words");
			setError("");
		}
	}

	const details = DICTIONARY_TYPES[kind];
	const others = draft.dictionaries.filter(other => other.id !== dictionary?.id);

	const save = async () => {
		const trimmed = name.trim();
		const comparable = trimmed.normalize("NFKC").toLowerCase();
		if (!trimmed) return setError("Name the dictionary.");
		if (others.some(other => other.name.normalize("NFKC").toLowerCase() === comparable))
			return setError(`Another dictionary is already named "${trimmed}".`);
		if (kind === "Patterns" && entries.length) {
			setChecking(true);
			try {
				const invalid = await check({ data: { patterns: entries } });

				if (invalid.length)
					return setError(
						`"${entries[invalid[0]!]!.slice(0, 32)}" isn't a valid regular expression${invalid.length > 1 ? `, and ${invalid.length - 1} more aren't either` : ""}.`
					);
			} catch {
				return setError("The patterns couldn't be checked. Try again.");
			} finally {
				setChecking(false);
			}
		}

		onSave({
			type: kind,
			id: dictionary?.id ?? newDictionaryId(trimmed, others),
			name: trimmed,
			entries
		} as Dictionary);
		onOpenChange(false);
	};

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={details.icon}
			title={
				dictionary ? dictionary.name : `New ${details.label.toLowerCase()} dictionary`
			}
			description={`A list of ${details.many} that rules can check against.`}
			error={error}
			saveLabel={isChecking ? "Checking…" : dictionary ? "Apply" : "Make dictionary"}
			onSave={() => void save()}
		>
			<div className="grid gap-5 rounded-[8px] bg-card p-4">
				<Labeled title="Name">
					<input
						aria-label="Dictionary name"
						value={name}
						maxLength={80}
						placeholder="Such as Invite links"
						autoComplete="off"
						className="h-10 w-full rounded-[5px] bg-secondary px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring"
						onChange={event => {
							setName(event.target.value);
							setError("");
						}}
					/>
				</Labeled>
				<Labeled
					title={details.label}
					description={`${details.help} ${countEntries(kind, entries.length)} so far.`}
				>
					<TextChips
						label={details.label}
						placeholder={`Type a ${details.one} and press Enter`}
						value={entries}
						maximum={MAX_DICTIONARY_ENTRIES}
						isList
						check={entry =>
							entry.length > details.maxLength
								? `Keep each ${details.one} to ${details.maxLength} characters.`
								: kind === "Domains" &&
									  entries.includes(entry.toLowerCase())
									? `${entry.toLowerCase()} is already in the list.`
									: null
						}
						onChange={next => {
							// Domains don't care about case, so they're kept lowercase.
							setEntries(
								kind === "Domains"
									? next.map(entry => entry.toLowerCase())
									: next
							);
							setError("");
						}}
					/>
				</Labeled>
			</div>
		</EditorDialog>
	);
}

/**
 * Names a new dictionary's ID after its name. Rules refer to it by ID, so it never changes.
 */
function newDictionaryId(name: string, others: readonly Dictionary[]): string {
	const base =
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 56) || "dictionary";
	const taken = new Set(others.map(other => other.id));
	let id = base;

	for (let suffix = 2; taken.has(id); suffix++) id = `${base}-${suffix}`;

	return id;
}
