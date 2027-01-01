import {
	Braces,
	Check,
	ChevronDown,
	Hash,
	Megaphone,
	X,
	BookOpen,
	FolderClosed,
	Plus,
	Volume2
} from "lucide-react";
import { useState, useId, useMemo, useRef } from "react";
import {
	Command,
	CommandEmpty,
	CommandInput,
	CommandItem,
	CommandList
} from "@/components/ui/Command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/Popover";
import type { Channel, Role } from "@/lib/Types";
import { cn } from "@/lib/Utils";

/** Text and announcement channels, the ones a webhook can post in. */
export const POSTABLE = new Set([0, 5]);

/**
 * The channel ID in a pasted ID, mention or channel link, or null.
 */
export function readChannelId(text: string): string | null {
	const trimmed = text.trim();

	return (
		/^(\d{17,20})$/.exec(trimmed)?.[1] ??
		/^<#(\d{17,20})>$/.exec(trimmed)?.[1] ??
		/discord(?:app)?\.com\/channels\/(?:\d+|@me)\/(\d{17,20})\/?$/.exec(trimmed)?.[1] ??
		null
	);
}

/**
 * Picks one channel to post in, searchable by name, with a button to clear it.
 */
export function ChannelSelect({
	label,
	value,
	channels,
	emptyLabel,
	variables = [],
	allowsId = false,
	className,
	onChange
}: {
	/** What the setting's called, for screen readers. */
	readonly label: string;
	/** The channel's ID, or "" for none. */
	readonly value: string;
	readonly channels: readonly Channel[];
	/** What it says with no channel, such as "Not logging". */
	readonly emptyLabel: string;
	/** Variables that hold a channel's ID, listed first, as `${name}` values. */
	readonly variables?: readonly { readonly value: string; readonly label: string }[];
	/** Whether a typed ID, mention or link can be used, for channels the list doesn't have. */
	readonly allowsId?: boolean;
	readonly className?: string;
	readonly onChange: (channelId: string) => void;
}) {
	const [isOpen, setOpen] = useState(false);
	const [search, setSearch] = useState("");
	const choices = channels.filter(channel => POSTABLE.has(channel.type));
	const current = channels.find(channel => channel.id === value);
	const variable = variables.find(entry => entry.value === value);
	const typed = allowsId ? readChannelId(search) : null;
	const pick = (next: string) => {
		onChange(next);
		setOpen(false);
	};

	return (
		<div className={cn("flex max-w-full items-center gap-1.5", className)}>
			<Popover
				open={isOpen}
				onOpenChange={open => {
					setOpen(open);
					if (open) setSearch("");
				}}
			>
				<PopoverTrigger asChild>
					<button
						type="button"
						aria-label={label}
						className={cn(
							"group flex h-10 min-w-0 flex-1 items-center gap-2 rounded-sm bg-secondary px-3 text-left text-[15.5px] transition-colors outline-none hover:bg-control-hover focus-visible:ring-2 focus-visible:ring-ring",
							!value && "text-muted-foreground"
						)}
					>
						{variable ? (
							<Braces
								aria-hidden="true"
								className="size-4 shrink-0 text-muted-foreground"
							/>
						) : value ? (
							<TextChannelIcon type={current?.type ?? 0} />
						) : null}
						<span className="min-w-0 flex-1 truncate">
							{variable
								? variable.label
								: value
									? (current?.name ??
										(allowsId
											? `Channel ${value}`
											: `Deleted channel (…${value.slice(-4)})`))
									: emptyLabel}
						</span>
						<ChevronDown
							aria-hidden="true"
							className="size-4 shrink-0 text-subtle transition-transform duration-200 group-data-[state=open]:rotate-180"
						/>
					</button>
				</PopoverTrigger>
				<PopoverContent
					align="end"
					sideOffset={6}
					collisionPadding={8}
					className="w-[min(320px,calc(100vw-32px))] rounded-md border-0 bg-secondary p-1.5 shadow-sheet"
				>
					<Command className="bg-transparent">
						<CommandInput
							placeholder={
								allowsId
									? "Search, or paste an ID or link"
									: "Search channels"
							}
							className="h-10 text-[15.5px]"
							value={search}
							onValueChange={setSearch}
						/>
						<CommandList className="max-h-[min(300px,var(--radix-popover-content-available-height))] pt-1">
							<CommandEmpty className="py-4 text-center text-[15px] text-muted-foreground">
								No channels match.
							</CommandEmpty>
							{typed && !choices.some(channel => channel.id === typed) ? (
								<CommandItem
									// Always shown while it's typed, whatever the search matches.
									value={search}
									className="min-h-10 gap-2.5 rounded-sm px-2.5 text-[15.5px]"
									onSelect={() => pick(typed)}
								>
									<Hash
										aria-hidden="true"
										className="size-4 shrink-0 text-muted-foreground"
									/>
									<span className="min-w-0 flex-1 truncate">
										Use channel {typed}
									</span>
								</CommandItem>
							) : null}
							{variables.map(entry => (
								<CommandItem
									key={entry.value}
									value={`${entry.label} ${entry.value}`}
									className="min-h-10 gap-2.5 rounded-sm px-2.5 text-[15.5px]"
									onSelect={() => pick(entry.value)}
								>
									<Braces
										aria-hidden="true"
										className="size-4 shrink-0 text-muted-foreground"
									/>
									<span className="min-w-0 flex-1 truncate">
										{entry.label}
									</span>
									{entry.value === value ? (
										<Check
											aria-hidden="true"
											className="size-4 text-foreground"
										/>
									) : null}
								</CommandItem>
							))}
							{choices.map(channel => (
								<CommandItem
									key={channel.id}
									value={`${channel.name} ${channel.id}`}
									className="min-h-10 gap-2.5 rounded-sm px-2.5 text-[15.5px]"
									onSelect={() => pick(channel.id)}
								>
									<TextChannelIcon type={channel.type} />
									<span className="min-w-0 flex-1 truncate">
										{channel.name}
									</span>
									{channel.id === value ? (
										<Check
											aria-hidden="true"
											className="size-4 text-foreground"
										/>
									) : null}
								</CommandItem>
							))}
						</CommandList>
					</Command>
				</PopoverContent>
			</Popover>
			{value ? (
				<button
					type="button"
					aria-label={`Clear ${label.toLowerCase()}`}
					title="Clear"
					className="grid size-10 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors duration-150 animate-in fade-in hover:bg-control-hover hover:text-foreground"
					onClick={() => onChange("")}
				>
					<X className="size-4" />
				</button>
			) : null}
		</div>
	);
}

function TextChannelIcon({ type }: { readonly type: number }) {
	const Icon = type === 5 ? Megaphone : Hash;

	return <Icon aria-hidden="true" className="size-4 shrink-0 text-subtle" />;
}

/**
 * The Discord ID format accepted for members, who are only ever entered by ID.
 */
const USER_ID = /^\d{17,20}$/;

/**
 * Something the picker can add: a role from the server, or a member's ID.
 */
interface Choice {
	readonly id: string;
	readonly name: string;
	/** A role's color as a number, 0 for none. */
	readonly color?: number;
	/** A channel's type, for its icon. */
	readonly type?: number;
}

/**
 * Chips for what's chosen, behind a + that opens a searchable menu, as on the old dashboard. Members
 * are added by typing their Discord ID; roles and channels are picked from the server's.
 */
export function EntityPicker({
	label,
	noun,
	value,
	roles = [],
	channels = [],
	dictionaries = [],
	maximum = Infinity,
	disabled = false,
	emptyLabel,
	onChange
}: {
	/** What the setting's called, for screen readers. */
	readonly label: string;
	readonly noun: "user" | "role" | "channel" | "dictionary";
	readonly value: readonly string[];
	/** The server's roles, when picking roles. */
	readonly roles?: readonly Role[];
	/** The server's channels and categories, when picking channels. */
	readonly channels?: readonly Channel[];
	/** The server's dictionaries that fit, when picking dictionaries. */
	readonly dictionaries?: readonly { readonly id: string; readonly name: string }[];
	readonly maximum?: number;
	readonly disabled?: boolean;
	/** What it says with nothing picked, such as "Not logging". */
	readonly emptyLabel?: string;
	readonly onChange: (value: string[]) => void;
}) {
	const listId = useId();
	const input = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const [isOpen, setOpen] = useState(false);
	const [search, setSearch] = useState("");
	const [active, setActive] = useState(0);
	const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
	const named: readonly Choice[] =
		noun === "channel" ? channels : noun === "dictionary" ? dictionaries : roles;
	const plural = noun === "dictionary" ? "dictionaries" : `${noun}s`;
	const byId = useMemo(
		() => new Map<string, Choice>(named.map(choice => [choice.id, choice])),
		[named]
	);
	const query = search.trim().toLowerCase();
	const options: readonly Choice[] =
		noun === "user" ? (USER_ID.test(query) ? [{ id: query, name: query }] : []) : named;
	const available = options.filter(choice => !value.includes(choice.id));
	const filtered =
		noun === "user"
			? available
			: available.filter(choice =>
					`${choice.name} ${choice.id}`.toLowerCase().includes(query)
				);
	const index = Math.min(active, Math.max(0, filtered.length - 1));
	const isFull = value.length >= maximum;

	const choose = (id: string) => {
		if (!available.some(choice => choice.id === id) || isFull) return;

		onChange([...value, id]);
		setOpen(false);
	};

	const highlight = (next: number) => {
		setActive(next);
		list.current
			?.querySelectorAll<HTMLElement>('[role="option"]')
			[next]?.scrollIntoView({ block: "nearest" });
	};

	const nameOf = (id: string) =>
		byId.get(id)?.name ?? (noun === "user" ? id : `missing ${noun} (…${id.slice(-4)})`);

	return (
		<div role="group" aria-label={label} className="flex flex-wrap items-center gap-2">
			<Popover
				open={isOpen}
				onOpenChange={next => {
					setOpen(next);
					setSearch("");
					setActive(0);
				}}
			>
				<PopoverTrigger asChild>
					<button
						type="button"
						aria-label={`Add ${label.toLowerCase()}`}
						disabled={
							disabled || isFull || (noun !== "user" && !available.length)
						}
						className="grid size-9 shrink-0 place-items-center rounded-sm bg-secondary pointer-coarse:size-11 text-foreground transition-colors hover:bg-control-hover disabled:pointer-events-none disabled:opacity-50"
					>
						<Plus className="size-5" />
					</button>
				</PopoverTrigger>
				<PopoverContent
					align="start"
					sideOffset={6}
					collisionPadding={8}
					aria-label={`Add ${label.toLowerCase()}`}
					className="flex max-h-[min(340px,var(--radix-popover-content-available-height))] w-[min(320px,calc(100vw-32px))] flex-col rounded-md border-0 bg-secondary p-2 shadow-sheet"
					onOpenAutoFocus={event => {
						event.preventDefault();
						input.current?.focus();
					}}
				>
					<input
						ref={input}
						role="combobox"
						aria-label={noun === "user" ? "User ID" : `Search ${plural}`}
						aria-expanded={isOpen}
						aria-controls={listId}
						aria-autocomplete="list"
						aria-activedescendant={
							filtered.length ? `${listId}-${index}` : undefined
						}
						placeholder={
							noun === "user"
								? "User ID"
								: noun === "role"
									? "Role"
									: noun === "dictionary"
										? "Dictionary"
										: "Channel or category"
						}
						inputMode={noun === "user" ? "numeric" : undefined}
						autoComplete="off"
						spellCheck={false}
						value={search}
						className="mb-1.5 h-10 w-full shrink-0 rounded-sm bg-card px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring"
						onChange={event => {
							setSearch(event.target.value);
							setActive(0);
						}}
						onKeyDown={event => {
							if (
								!["ArrowDown", "ArrowUp", "Home", "End", "Enter"].includes(
									event.key
								)
							)
								return;

							event.preventDefault();
							if (!filtered.length) return;

							if (event.key === "Enter") choose(filtered[index]!.id);
							else if (event.key === "Home") highlight(0);
							else if (event.key === "End") highlight(filtered.length - 1);
							else
								highlight(
									(index +
										(event.key === "ArrowDown" ? 1 : -1) +
										filtered.length) %
										filtered.length
								);
						}}
					/>
					<div
						ref={list}
						id={listId}
						role="listbox"
						aria-label={
							noun === "user"
								? "Users"
								: noun === "role"
									? "Roles"
									: noun === "dictionary"
										? "Dictionaries"
										: "Channels"
						}
						className="min-h-0 overflow-y-auto overscroll-contain"
					>
						{filtered.map((choice, position) => (
							<button
								key={choice.id}
								type="button"
								role="option"
								id={`${listId}-${position}`}
								aria-selected={position === index}
								tabIndex={-1}
								data-active={position === index ? "true" : undefined}
								className="flex min-h-10 w-full items-center gap-2.5 rounded-sm px-2.5 py-2 text-left text-[15.5px] data-[active=true]:bg-control-hover"
								onPointerMove={() => setActive(position)}
								onMouseDown={event => event.preventDefault()}
								onClick={() => choose(choice.id)}
							>
								{noun === "user" ? (
									<Plus className="size-4" />
								) : noun === "channel" ? (
									<ChannelIcon type={choice.type} />
								) : noun === "dictionary" ? (
									<BookOpen
										aria-hidden="true"
										className="size-4 shrink-0"
									/>
								) : (
									<RoleDot color={choice.color} />
								)}
								<span className="min-w-0 break-words">
									{noun === "user" ? `Add ${choice.name}` : choice.name}
								</span>
							</button>
						))}
						{!filtered.length ? (
							<p className="px-2.5 py-2 text-[15px] text-muted-foreground">
								{noun === "user"
									? value.includes(query)
										? "This user is already added."
										: query
											? "Enter a valid Discord user ID."
											: "Enter a Discord user ID."
									: `No matching ${plural}`}
							</p>
						) : null}
					</div>
				</PopoverContent>
			</Popover>

			{!value.length ? (
				<span className="text-[15px] text-muted-foreground animate-in fade-in">
					{emptyLabel ?? `No ${plural} added`}
				</span>
			) : null}

			{value.map(id => (
				<span
					key={id}
					className={cn(
						// Leaves room for the +, so one long name doesn't push itself onto a line below it.
						"inline-flex min-h-9 max-w-[calc(100%-3.25rem)] min-w-0 items-center gap-2 rounded-sm bg-secondary py-1 pr-1 pl-3 text-[15px] duration-150 animate-in fade-in zoom-in-95",
						leaving.has(id) &&
							"animate-out fade-out zoom-out-95 fill-mode-forwards"
					)}
					onAnimationEnd={() => {
						if (!leaving.has(id)) return;

						setLeaving(
							current => new Set([...current].filter(other => other !== id))
						);
						onChange(value.filter(other => other !== id));
					}}
				>
					{noun === "role" && byId.has(id) ? (
						<RoleDot color={byId.get(id)?.color} />
					) : noun === "channel" && byId.has(id) ? (
						<ChannelIcon type={byId.get(id)?.type} />
					) : null}
					<span className="min-w-0 wrap-anywhere">{nameOf(id)}</span>
					<button
						type="button"
						aria-label={`Remove ${nameOf(id)}`}
						disabled={disabled || leaving.has(id)}
						className="grid size-7 shrink-0 place-items-center rounded-sm pointer-coarse:size-9 text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none"
						onClick={() => setLeaving(current => new Set(current).add(id))}
					>
						<X className="size-4" />
					</button>
				</span>
			))}
		</div>
	);
}

/**
 * A role's color as a dot, grey when it has none.
 */
function RoleDot({ color = 0 }: { readonly color?: number }) {
	const isValid = Number.isInteger(color) && color > 0 && color <= 0xffffff;

	return (
		<span
			aria-hidden="true"
			className="size-2.5 shrink-0 rounded-full bg-[#9baab2]"
			style={
				isValid
					? { backgroundColor: `#${color.toString(16).padStart(6, "0")}` }
					: undefined
			}
		/>
	);
}

/**
 * A channel's icon: a folder for a category, a speaker for voice, a megaphone for announcements.
 */
function ChannelIcon({ type = 0 }: { readonly type?: number }) {
	const Icon =
		type === 4
			? FolderClosed
			: type === 2 || type === 13
				? Volume2
				: type === 5
					? Megaphone
					: Hash;

	return <Icon aria-hidden="true" className="size-4 shrink-0 text-subtle" />;
}
