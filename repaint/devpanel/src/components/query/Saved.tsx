import { Bookmark, Trash2 } from "lucide-react";
import { useContext, useState, type FormEvent, type ReactNode } from "react";
import { z } from "zod";

import { ConfigPathsContext } from "@/components/query/Builder";
import { Button } from "@/components/ui/Button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList
} from "@/components/ui/Command";
import { Input } from "@/components/ui/Input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/Popover";
import { BuilderQuerySchema, checkQuery, type BuilderQuery, type ConfigPaths } from "@/lib/Query";

const SavedQuerySchema = z.union([
	z.object({
		name: z.string().min(1).max(80),
		mode: z.literal("builder"),
		query: BuilderQuerySchema,
		/** A condition left for whoever loads it to fill in, such as a server ID. */
		needs: z.number().int().optional()
	}),
	z.object({ name: z.string().min(1).max(80), mode: z.literal("editor"), sql: z.string() })
]);

export type SavedQuery = z.infer<typeof SavedQuerySchema>;

/** The query on screen, which can be saved under a name. */
export type SavedDraft =
	| { readonly mode: "builder"; readonly query: BuilderQuery }
	| { readonly mode: "editor"; readonly sql: string };

// shortcut: saved queries live in this browser only; give them a table if developers should share them.
const STORAGE_KEY = "devpanel:saved-queries";

const BUILT_IN: readonly SavedQuery[] = [
	{
		name: "Stuck reports",
		mode: "builder",
		query: {
			table: "MessageReport",
			where: [
				{ column: "status", op: "in", value: ["Pending"] },
				{ column: "reported_at", op: "olderThan", value: { amount: 1, unit: "days" } }
			],
			columns: [],
			order: [{ column: "reported_at", direction: "asc" }],
			limit: 100
		}
	},
	{
		name: "A server's config",
		mode: "builder",
		query: {
			table: "Config",
			where: [{ column: "id", op: "eq" }],
			columns: [],
			order: [],
			limit: 1
		},
		needs: 0
	},
	{
		name: "A server's plan grants",
		mode: "builder",
		query: {
			table: "TierGrant",
			where: [{ column: "guild_id", op: "eq" }],
			columns: [],
			order: [{ column: "created_at", direction: "desc" }],
			limit: 100
		},
		needs: 0
	},
	{
		name: "A server's raised limits",
		mode: "builder",
		query: {
			table: "LimitOverride",
			where: [{ column: "guild_id", op: "eq" }],
			columns: [],
			order: [{ column: "created_at", direction: "desc" }],
			limit: 100
		},
		needs: 0
	},
	{
		name: "Recent dev panel actions",
		mode: "builder",
		query: {
			table: "DevAuditEntry",
			where: [],
			columns: [],
			order: [{ column: "created_at", direction: "desc" }],
			limit: 100
		}
	}
];

/**
 * Reads this browser's saved queries.
 *
 * @returns The queries, skipping any that no longer parse.
 */
function readMine(): SavedQuery[] {
	try {
		const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");

		return Array.isArray(stored)
			? stored.flatMap(entry => {
					const parsed = SavedQuerySchema.safeParse(entry);

					return parsed.success ? [parsed.data] : [];
				})
			: [];
	} catch {
		return [];
	}
}

/**
 * Checks a saved query still fits the schema. A filled-in condition left empty on purpose counts.
 *
 * @param saved The query.
 * @param paths The config paths.
 * @returns Whether it can be loaded.
 */
function isUsable(saved: SavedQuery, paths: ConfigPaths): boolean {
	if (saved.mode === "editor") return true;

	const query: BuilderQuery = {
		...saved.query,
		where: saved.query.where.filter((_, index) => index !== saved.needs)
	};

	return checkQuery(query, paths).length === 0;
}

/**
 * The saved queries menu: the built-in ones, this browser's, and a form that saves the current one.
 *
 * @param props What loading does, and the query as it is now.
 * @returns The menu.
 */
export function SavedMenu({
	onLoad,
	current
}: {
	readonly onLoad: (saved: SavedQuery) => void;
	readonly current: SavedDraft | null;
}): ReactNode {
	const paths = useContext(ConfigPathsContext);
	const [isOpen, setOpen] = useState(false);
	const [mine, setMine] = useState<SavedQuery[]>([]);
	const [name, setName] = useState("");

	const store = (next: SavedQuery[]): void => {
		setMine(next);
		localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
	};

	function save(event: FormEvent): void {
		event.preventDefault();

		const trimmed = name.trim();

		if (!trimmed || !current) return;

		store([
			{ ...current, name: trimmed } as SavedQuery,
			...mine.filter(entry => entry.name !== trimmed)
		]);
		setName("");
	}

	const item = (saved: SavedQuery, isMine: boolean): ReactNode => {
		const isFine = isUsable(saved, paths);

		return (
			<CommandItem
				key={`${isMine ? "mine" : "built"}-${saved.name}`}
				value={`${isMine ? "mine" : "built"} ${saved.name}`}
				disabled={!isFine}
				onSelect={() => {
					onLoad(saved);
					setOpen(false);
				}}
				className="group py-2"
			>
				<span className="grid min-w-0">
					<span className="truncate text-[15px] font-medium">{saved.name}</span>
					<span className="truncate text-[13.5px] text-subtle">
						{!isFine
							? "No longer matches the schema"
							: saved.mode === "editor"
								? "SQL"
								: saved.query.table}
					</span>
				</span>
				{isMine ? (
					<button
						type="button"
						aria-label={`Delete ${saved.name}`}
						onClick={event => {
							event.stopPropagation();
							store(mine.filter(entry => entry !== saved));
						}}
						className="pointer-events-auto ml-auto grid size-8 shrink-0 place-items-center rounded-[8px] text-subtle opacity-0 transition-opacity group-data-[selected=true]:opacity-100 hover:bg-control-hover hover:text-destructive focus-visible:opacity-100"
					>
						<Trash2 className="size-4" />
					</button>
				) : null}
			</CommandItem>
		);
	};

	return (
		<Popover
			open={isOpen}
			onOpenChange={next => {
				setOpen(next);

				if (next) setMine(readMine());
			}}
		>
			<PopoverTrigger asChild>
				<Button variant="secondary" className="h-9 text-[15px]">
					<Bookmark />
					Saved
				</Button>
			</PopoverTrigger>
			<PopoverContent align="start" className="w-[340px] p-0">
				<Command>
					<CommandInput placeholder="Find a saved query" className="text-[15px]" />
					<CommandList className="max-h-[320px]">
						<CommandEmpty>Nothing saved has that name.</CommandEmpty>
						<CommandGroup heading="Built in">
							{BUILT_IN.map(saved => item(saved, false))}
						</CommandGroup>
						{mine.length ? (
							<CommandGroup heading="Yours, in this browser">
								{mine.map(saved => item(saved, true))}
							</CommandGroup>
						) : null}
					</CommandList>
				</Command>
				<form onSubmit={save} className="flex gap-2 border-t border-border p-2.5">
					<Input
						aria-label="Name for this query"
						placeholder="Name this query"
						value={name}
						maxLength={80}
						onChange={event => setName(event.target.value)}
						disabled={!current}
						className="h-9 text-[15px] md:text-[15px]"
					/>
					<Button
						type="submit"
						size="sm"
						className="h-9"
						disabled={!current || !name.trim()}
					>
						Save
					</Button>
				</form>
			</PopoverContent>
		</Popover>
	);
}
