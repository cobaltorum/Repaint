import { useNavigate, useSearch } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import type { RawGuildConfig } from "@repaint/config";
import { ChevronRight, LoaderCircle, PenLine, RotateCcw, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { MessageEditor } from "@/components/message-editor/MessageEditor";
import { DelayInput } from "@/components/settings/Inputs";
import { PageHeader, SettingBox, SettingSection } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogTitle
} from "@/components/ui/Dialog";
import { useDraft } from "@/lib/Draft";
import { findPage } from "@/lib/Pages";
import { cn } from "@/lib/Utils";
import {
	loadResponse,
	loadResponseList,
	type ResponseDetails,
	type ResponseSummary
} from "@/server/Settings";

type Override = RawGuildConfig["responses"]["overrides"][number];

/** Group names that read better than their key, such as "quick" for quick actions. */
const GROUP_NAMES: Readonly<Record<string, string>> = {
	command: "Commands in general",
	quick: "Quick actions",
	logging: "Logs",
	detection: "AI Auto Moderation"
};

/**
 * A response group's name from its key's first part, such as "ban_request" → "Ban request".
 */
export function groupName(prefix: string): string {
	const words = prefix.replaceAll("_", " ");

	return GROUP_NAMES[prefix] ?? words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A response's name inside its group, such as "Purge Invalid Count" in purge → "Invalid count".
 * Words in capitals, such as ID or DM, stay that way.
 */
export function shortLabel(label: string, prefix: string): string {
	const words = label.split(" ");
	const prefixWords = prefix.split("_");
	const isPrefixed =
		words.length > prefixWords.length &&
		prefixWords.every((word, index) => words[index]!.toLowerCase() === word);
	const rest = (isPrefixed ? words.slice(prefixWords.length) : words).map(word =>
		word.length > 1 && word === word.toUpperCase() ? word : word.toLowerCase()
	);
	const text = rest.join(" ");

	return text.charAt(0).toUpperCase() + text.slice(1);
}

let listRequest: Promise<ResponseSummary[]> | null = null;
/** The list once loaded, so coming back to the page shows it straight away. */
let loadedList: ResponseSummary[] | null = null;
const details = new Map<string, Promise<ResponseDetails>>();

/**
 * Responses: every message Repaint sends, grouped by what sends it, each opening in the message
 * editor.
 */
export function ResponsesPage() {
	const { draft, update } = useDraft();
	const page = findPage("responses");
	const getList = useServerFn(loadResponseList);
	const getResponse = useServerFn(loadResponse);
	const [list, setList] = useState<ResponseSummary[] | null>(loadedList);
	const [search, setSearch] = useState("");
	const [isEditedOnly, setEditedOnly] = useState(false);
	const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set());
	const [loading, setLoading] = useState<string | null>(null);
	const [editing, setEditing] = useState<ResponseDetails | null>(null);
	const [isEditorOpen, setEditorOpen] = useState(false);
	const [isResetting, setResetting] = useState(false);
	const overrides = draft.responses.overrides;
	const edited = useMemo(() => new Map(overrides.map(entry => [entry.key, entry])), [overrides]);
	// Another page can send someone straight to a response, such as the error log's "Fix it".
	const { open: requested } = useSearch({ strict: false }) as { readonly open?: string };
	const navigate = useNavigate();

	useEffect(() => {
		let isCurrent = true;

		listRequest ??= getList().then(
			next => (loadedList = next),
			error => {
				listRequest = null;
				throw error;
			}
		);
		listRequest.then(
			next => isCurrent && setList(next),
			() => toast.error("Couldn't load the responses")
		);

		return () => {
			isCurrent = false;
		};
	}, [getList]);

	const terms = search
		.toLowerCase()
		.split(/[\s._]+/)
		.filter(Boolean);
	const groups = useMemo(() => {
		const words = search
			.toLowerCase()
			.split(/[\s._]+/)
			.filter(Boolean);
		const result = new Map<string, ResponseSummary[]>();

		for (const response of list ?? []) {
			if (isEditedOnly && !edited.has(response.key as Override["key"])) continue;

			const text = `${response.label} ${response.key}`.toLowerCase();

			if (!words.every(word => text.includes(word))) continue;

			const prefix = response.key.split(".")[0]!;

			result.set(prefix, [...(result.get(prefix) ?? []), response]);
		}

		return [...result].sort(([left], [right]) =>
			groupName(left).localeCompare(groupName(right))
		);
	}, [list, search, isEditedOnly, edited]);

	// Starts loading a response when it's pointed at, so it's usually ready by the click.
	const fetchDetails = (key: string) => {
		let request = details.get(key);

		if (!request) {
			request = getResponse({ data: { key } });
			details.set(key, request);
			request.catch(() => details.delete(key));
		}

		return request;
	};

	const open = async (response: ResponseSummary) => {
		// A spinner only for a slow load; a quick one would just flicker.
		const spinner = setTimeout(() => setLoading(response.key), 200);

		try {
			setEditing(await fetchDetails(response.key));
			setEditorOpen(true);
		} catch {
			toast.error(`Couldn't open ${response.label}`);
		} finally {
			clearTimeout(spinner);
			setLoading(null);
		}
	};

	const setOverride = (key: string, override: Omit<Override, "key"> | null) =>
		update(config => {
			const rest = config.responses.overrides.filter(entry => entry.key !== key);

			config.responses.overrides = override
				? [...rest, { key: key as Override["key"], ...override }]
				: rest;
		});

	useEffect(() => {
		const response = requested && list?.find(entry => entry.key === requested);

		if (!response) return;

		void navigate({ to: ".", search: {}, replace: true, resetScroll: false });
		void open(response);
		// open is remade every render; the request is what matters.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [requested, list]);

	if (!page) return null;

	const override = editing ? edited.get(editing.key as Override["key"]) : undefined;
	const isSearching = terms.length > 0 || isEditedOnly;

	return (
		<>
			<PageHeader icon={page.icon} title={page.title} />

			<SettingSection label="Behaviour">
				<SettingBox
					title="Delete error messages"
					description="Messages about something going wrong remove themselves after this long."
				>
					<DelayInput
						label="Delete error messages after"
						offLabel="Keep them"
						maximum={20_000}
						value={draft.responses.error_delete_after_ms}
						onChange={delay =>
							update(
								config =>
									void (config.responses.error_delete_after_ms = delay)
							)
						}
					/>
				</SettingBox>
			</SettingSection>

			<section className="mb-7">
				<div className="mb-2.5 flex flex-wrap items-end gap-x-4 gap-y-3">
					<div className="mr-auto grid gap-0.5">
						<h2 className="ml-1 text-[15px] font-bold tracking-[0.05em] text-muted-foreground uppercase">
							Messages
						</h2>
						<p className="ml-1 text-[15px] text-subtle">
							{list
								? edited.size
									? `${edited.size} of ${list.length} use your own wording.`
									: `All ${list.length} use Repaint's wording.`
								: "Loading…"}
						</p>
					</div>
					<div
						role="radiogroup"
						aria-label="Show"
						className="flex rounded-[7px] bg-card p-1"
					>
						{(
							[
								[false, "All"],
								[true, `Edited${edited.size ? ` (${edited.size})` : ""}`]
							] as const
						).map(([value, label]) => (
							<button
								key={label}
								type="button"
								role="radio"
								aria-checked={isEditedOnly === value}
								className="h-8 rounded-[5px] px-3.5 text-[14.5px] font-medium text-muted-foreground transition-colors hover:text-foreground aria-checked:bg-secondary aria-checked:text-foreground"
								onClick={() => setEditedOnly(value)}
							>
								{label}
							</button>
						))}
					</div>
					<label className="flex h-10 w-72 items-center gap-2 rounded-[5px] bg-card px-3 focus-within:ring-2 focus-within:ring-ring max-sm:w-full">
						<Search aria-hidden="true" className="size-4 shrink-0 text-subtle" />
						<input
							type="search"
							aria-label="Search responses"
							placeholder="Search by command or log"
							value={search}
							className="min-w-0 flex-1 bg-transparent text-[15.5px] outline-none placeholder:text-subtle"
							onChange={event => setSearch(event.target.value)}
						/>
					</label>
				</div>

				<div className="grid gap-2">
					{groups.map(([prefix, responses]) => {
						const isOpen = isSearching || openGroups.has(prefix);
						const editedCount = responses.filter(response =>
							edited.has(response.key as Override["key"])
						).length;

						return (
							<div
								key={prefix}
								className="overflow-hidden rounded-[10px] bg-card duration-200 animate-in fade-in"
							>
								<button
									type="button"
									aria-expanded={isOpen}
									disabled={isSearching}
									className="flex w-full items-center gap-2.5 px-4 py-3.5 text-left transition-colors outline-none hover:bg-card-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:hover:bg-transparent"
									onClick={() =>
										setOpenGroups(current => {
											const next = new Set(current);

											if (!next.delete(prefix)) next.add(prefix);

											return next;
										})
									}
								>
									<ChevronRight
										aria-hidden="true"
										className={cn(
											"size-[18px] shrink-0 text-subtle transition-transform duration-200 ease-out-quint",
											isOpen && "rotate-90"
										)}
									/>
									<span className="text-[16.5px] font-semibold">
										{groupName(prefix)}
									</span>
									<span className="text-[15px] text-subtle tabular-nums">
										{responses.length}
									</span>
									{editedCount ? (
										<span className="ml-auto rounded-[4px] bg-primary/15 px-2 py-0.5 text-[13.5px] font-medium text-lilac">
											{editedCount} edited
										</span>
									) : null}
								</button>
								<div
									inert={!isOpen}
									className={cn(
										"grid transition-[grid-template-rows,opacity] duration-300 ease-out-quint",
										isOpen
											? "grid-rows-[1fr] opacity-100"
											: "grid-rows-[0fr] opacity-0"
									)}
								>
									<ul className="min-h-0 overflow-hidden">
										{responses.map(response => {
											const entry = edited.get(
												response.key as Override["key"]
											);

											return (
												<li
													key={response.key}
													className="border-t border-white/[0.06]"
												>
													<button
														type="button"
														className="group flex w-full items-center gap-4 py-3 pr-4 pl-11 text-left transition-colors outline-none hover:bg-card-hover focus-visible:bg-card-hover"
														onPointerEnter={() =>
															void fetchDetails(
																response.key
															).catch(() => undefined)
														}
														onFocus={() =>
															void fetchDetails(
																response.key
															).catch(() => undefined)
														}
														onClick={() =>
															void open(response)
														}
													>
														<span className="grid min-w-0 flex-1 gap-0.5">
															<span className="text-[15.5px] font-medium">
																{shortLabel(
																	response.label,
																	prefix
																)}
															</span>
															<code className="truncate font-mono text-[13px] text-subtle">
																{response.key}
															</code>
														</span>
														{entry?.enabled === false ? (
															<Badge>Off</Badge>
														) : entry ? (
															<Badge tone="edited">
																Edited
															</Badge>
														) : null}
														{loading === response.key ? (
															<LoaderCircle
																aria-label="Opening"
																className="size-[18px] shrink-0 animate-spin text-muted-foreground"
															/>
														) : (
															<PenLine
																aria-hidden="true"
																className="size-[18px] shrink-0 text-subtle transition-colors group-hover:text-foreground"
															/>
														)}
													</button>
												</li>
											);
										})}
									</ul>
								</div>
							</div>
						);
					})}

					{list && !groups.length ? (
						<p className="rounded-[10px] bg-card px-5 py-6 text-center text-[15.5px] text-muted-foreground duration-200 animate-in fade-in">
							{isEditedOnly && !terms.length
								? "Every response uses Repaint's wording."
								: `No responses match “${search.trim()}”. Try a command or log name.`}
						</p>
					) : null}
				</div>

				{edited.size ? (
					<button
						type="button"
						className="mt-3 ml-1 inline-flex items-center gap-2 text-[15px] text-muted-foreground transition-colors hover:text-destructive"
						onClick={() => setResetting(true)}
					>
						<RotateCcw aria-hidden="true" className="size-4" />
						Put all {edited.size} back to Repaint's wording
					</button>
				) : null}
			</section>

			{editing ? (
				<MessageEditor
					open={isEditorOpen}
					onOpenChange={setEditorOpen}
					title={editing.label}
					template={override?.template ?? editing.template}
					variables={editing.variables}
					format={editing.format}
					attachments={editing.attachments}
					removedAttachments={override?.removed_attachments}
					enabled={override?.enabled ?? true}
					allowDisable
					onReset={override ? () => setOverride(editing.key, null) : undefined}
					onSave={(template, enabled, removed) => {
						const isDefault =
							enabled &&
							!removed.length &&
							JSON.stringify(template) === JSON.stringify(editing.template);

						setOverride(
							editing.key,
							isDefault
								? null
								: {
										enabled,
										template,
										...(removed.length
											? { removed_attachments: removed }
											: {})
									}
						);
					}}
				/>
			) : null}

			<Dialog open={isResetting} onOpenChange={setResetting}>
				<DialogContent className="rounded-[10px] border-0 bg-card sm:max-w-md">
					<DialogTitle className="text-xl font-semibold">
						Put every response back?
					</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						All {edited.size} edited responses go back to Repaint's wording, and
						any you turned off start sending again. You can still discard this
						before saving.
					</DialogDescription>
					<div className="flex justify-end gap-2">
						<DialogClose asChild>
							<Button variant="secondary" className="rounded-[6px]">
								Cancel
							</Button>
						</DialogClose>
						<Button
							variant="destructive"
							className="rounded-[6px]"
							onClick={() => {
								update(config => void (config.responses.overrides = []));
								setResetting(false);
							}}
						>
							Put them back
						</Button>
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}

function Badge({ tone, children }: { readonly tone?: "edited"; readonly children: string }) {
	return (
		<span
			className={cn(
				"shrink-0 rounded-[4px] px-2 py-0.5 text-[13.5px] font-medium",
				tone === "edited"
					? "bg-primary/15 text-lilac"
					: "bg-secondary text-muted-foreground"
			)}
		>
			{children}
		</span>
	);
}
