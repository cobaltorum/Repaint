import {
	useCallback,
	useReducer,
	useState,
	useEffect,
	useMemo,
	useRef,
	type KeyboardEvent,
	type ReactNode
} from "react";
import type {
	ResponseVariableDefinitions,
	ResponseAttachmentDefinition,
	ResponseFormat,
	ResponseTemplate
} from "@repaint/responses";
import { Search, FileText, Redo2, Undo2, X } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { flushSync } from "react-dom";
import {
	isObject,
	describePath,
	exampleValues,
	partProblemMessage,
	unfinishedPart,
	type Template
} from "./Template";
import { cn } from "@/lib/Utils";
import { TEXT_INPUT } from "@/pages/commands/editor/Fields";
import { HelpTip } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/Dialog";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { previewMessage, type MessagePreview } from "@/server/Settings";
import { isBlocks, toBlocks as convertToBlocks, toClassic } from "./Blocks";
import { Canvas } from "./Canvas";
import { HoldChecks, PartChecks } from "./Parts";
import { insertText, isSuggesting } from "./Suggest";
import { DiscordPreview } from "./DiscordMessage";

/** How many undo steps are kept. */
const UNDO_LIMIT = 60;

/** Edits to the same field closer together than this share one undo step. */
const GROUP_MS = 700;

interface Snapshot {
	readonly template: Template;
	readonly enabled: boolean;
}

interface DraftState extends Snapshot {
	/** The Raw tab's text, which can be mid-edit and not valid JSON. */
	readonly raw: string;
	/** Why the Raw text isn't a template, or "" when it is. */
	readonly rawError: string;
	readonly past: readonly Snapshot[];
	readonly future: readonly Snapshot[];
	/** The field the last change was to, and when, so typing makes one undo step. */
	readonly group: { readonly key: string; readonly at: number } | null;
}

type Action =
	| { type: "change"; template: Template; group?: string }
	| { type: "raw"; raw: string }
	| { type: "enabled"; enabled: boolean }
	| { type: "undo" }
	| { type: "redo" };

const stringify = (template: Template) => JSON.stringify(template, null, 2);

function record(
	state: DraftState,
	group: string | undefined,
	next: Partial<DraftState>
): DraftState {
	const now = Date.now();
	const isGrouped =
		group !== undefined && state.group?.key === group && now - state.group.at < GROUP_MS;

	return {
		...state,
		...next,
		past: isGrouped
			? state.past
			: [...state.past, { template: state.template, enabled: state.enabled }].slice(
					-UNDO_LIMIT
				),
		future: [],
		group: group === undefined ? null : { key: group, at: now }
	};
}

function reduce(state: DraftState, action: Action): DraftState {
	switch (action.type) {
		case "change":
			return record(state, action.group, {
				template: action.template,
				raw: stringify(action.template),
				rawError: ""
			});
		case "raw": {
			try {
				const parsed: unknown = JSON.parse(action.raw);

				if (!isObject(parsed)) throw new Error("The message must be a JSON object.");

				return record(state, "raw", {
					template: parsed,
					raw: action.raw,
					rawError: ""
				});
			} catch (error) {
				return { ...state, raw: action.raw, rawError: (error as Error).message };
			}
		}
		case "enabled":
			return record(state, undefined, { enabled: action.enabled });
		case "undo":
		case "redo": {
			const from = action.type === "undo" ? state.past : state.future;
			const target = from.at(-1);

			if (!target) return state;

			const current = { template: state.template, enabled: state.enabled };

			return {
				...state,
				...target,
				raw: stringify(target.template),
				rawError: "",
				past:
					action.type === "undo"
						? state.past.slice(0, -1)
						: [...state.past, current],
				future:
					action.type === "undo"
						? [...state.future, current]
						: state.future.slice(0, -1),
				group: null
			};
		}
	}
}

/**
 * The message being edited, with undo and redo. Visual edits and Raw edits share one history.
 */
export function useMessageDraft(initial: Template, initialEnabled: boolean) {
	const [state, dispatch] = useReducer(reduce, null, () => ({
		template: initial,
		enabled: initialEnabled,
		raw: stringify(initial),
		rawError: "",
		past: [],
		future: [],
		group: null
	}));

	return {
		template: state.template,
		enabled: state.enabled,
		raw: state.raw,
		rawError: state.rawError,
		canUndo: state.past.length > 0,
		canRedo: state.future.length > 0,
		change: useCallback(
			(template: Template, group?: string) =>
				dispatch({ type: "change", template, group }),
			[]
		),
		setRaw: useCallback((raw: string) => dispatch({ type: "raw", raw }), []),
		setEnabled: useCallback((enabled: boolean) => dispatch({ type: "enabled", enabled }), []),
		undo: useCallback(() => dispatch({ type: "undo" }), []),
		redo: useCallback(() => dispatch({ type: "redo" }), [])
	};
}

/**
 * Every variable the message can use, with what it holds and an example.
 */
export function VariablesTab({ variables }: { readonly variables: ResponseVariableDefinitions }) {
	const [search, setSearch] = useState("");
	const query = search.trim().toLowerCase();
	const entries = Object.entries(variables).filter(([name, definition]) =>
		`${name} ${definition.description}`.toLowerCase().includes(query)
	);

	return (
		<div className="grid gap-4">
			<div className="grid gap-3">
				<label className="relative">
					<Search
						aria-hidden="true"
						className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle"
					/>
					<input
						type="search"
						aria-label="Search variables"
						placeholder="Search variables"
						autoComplete="off"
						spellCheck={false}
						value={search}
						className={cn(TEXT_INPUT, "pl-9")}
						onChange={event => setSearch(event.target.value)}
					/>
				</label>
				<p className="text-[14.5px] leading-relaxed text-muted-foreground">
					Write a variable as{" "}
					<code className="rounded-[3px] bg-secondary px-1 font-mono text-[13.5px] text-lilac">
						{"${name}"}
					</code>
					, or change it with{" "}
					<code className="rounded-[3px] bg-secondary px-1 font-mono text-[13.5px] text-lilac">
						{"${name | upper}"}
					</code>
					: lower, upper, capitalize, and truncate:100 to cut it to 100 characters.
					Preview fills in the examples.
				</p>
			</div>

			<ul className="grid gap-px overflow-hidden rounded-[8px] bg-white/[0.06]">
				{entries.map(([name, definition]) => (
					<li
						key={name}
						className="grid gap-2 bg-card px-4 py-3.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,16rem)] sm:items-center sm:gap-6"
					>
						<div className="grid min-w-0 gap-0.5">
							<div className="flex flex-wrap items-center gap-2">
								<code className="font-mono text-[14.5px] break-all text-lilac">
									{name}
								</code>
								<span className="rounded-[4px] bg-secondary px-1.5 py-px text-[12.5px] text-muted-foreground">
									{definition.type === "collection"
										? "list"
										: definition.type}
									{"nullable" in definition && definition.nullable
										? ", can be empty"
										: ""}
								</span>
							</div>
							<span className="text-[14.5px] text-muted-foreground">
								{definition.description}
							</span>
						</div>
						<span className="min-w-0 text-[14px] text-subtle">
							{definition.type === "collection" ? (
								`Each item has ${Object.keys(definition.items).join(", ") || "no properties"}`
							) : (
								<>
									Example:{" "}
									<code className="font-mono break-all text-muted-foreground">
										{definition.example === null ||
										definition.example === ""
											? "empty"
											: String(definition.example)}
									</code>
								</>
							)}
						</span>
					</li>
				))}
				{!entries.length ? (
					<li className="bg-card px-4 py-6 text-center text-[15px] text-muted-foreground">
						No variables match “{search}”.
					</li>
				) : null}
			</ul>
		</div>
	);
}

/**
 * What a message editor is given and hands back.
 */
export interface MessageEditorProps {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	/** Which message this is, such as "Reply" or "On cooldown". */
	readonly title: string;
	readonly template: unknown;
	readonly variables: ResponseVariableDefinitions;
	/** Whether the message is sent at all, for messages that can be turned off. */
	readonly enabled?: boolean;
	readonly allowDisable?: boolean;
	/** Puts the message back to its default. Shown as "Use default" when given. */
	readonly onReset?: () => void;
	/** "text" for a response sent as the text of a file, which has no message parts. */
	readonly format?: ResponseFormat;
	/** The built-in files the bot can send with it, by ID. */
	readonly attachments?: Readonly<Record<string, ResponseAttachmentDefinition>>;
	/** The built-in files turned off. */
	readonly removedAttachments?: readonly string[];
	readonly onSave: (
		template: ResponseTemplate,
		enabled: boolean,
		removedAttachments: string[]
	) => void;
}

const MODES = [
	["edit", "Edit"],
	["preview", "Preview"]
] as const;

const EDIT_TABS = [
	["visual", "Visual"],
	["raw", "Raw"],
	["variables", "Variables"]
] as const;

type Mode = (typeof MODES)[number][0];
type EditTab = (typeof EDIT_TABS)[number][0];

type Status = { readonly state: "checking" } | MessagePreview;

/** What Preview last showed that worked: a message, or a file's text. */
type Rendered = Extract<MessagePreview, { status: "ready" | "text" }>;

/**
 * The message editor: the message drawn as Discord shows it and edited in place, its JSON, its
 * variables, and a preview rendered by the bot's own compiler.
 */
export function MessageEditor(props: MessageEditorProps) {
	// Each opening starts a new session from the message; the old one stays while it animates out.
	const [session, setSession] = useState(0);
	const [wasOpen, setWasOpen] = useState(props.open);

	if (props.open !== wasOpen) {
		setWasOpen(props.open);
		if (props.open) setSession(session + 1);
	}

	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			<EditorSession key={session} {...props} />
		</Dialog>
	);
}

/**
 * One time the editor is open. It starts from the message each time it opens.
 */
function EditorSession({
	title,
	template,
	variables,
	enabled = true,
	allowDisable,
	onReset,
	format = "message",
	attachments = {},
	removedAttachments = [],
	onSave,
	onOpenChange
}: MessageEditorProps) {
	const { workspace } = useDraft();
	const preview = useServerFn(previewMessage);
	const initial = useRef(isObject(template) ? structuredClone(template) : {});
	const draft = useMessageDraft(initial.current, enabled);
	const isText = format === "text";
	const [mode, setMode] = useState<Mode>("edit");
	const [tab, setTab] = useState<EditTab>("visual");
	const [shown, panel] = useSlide(mode === "edit" ? tab : "preview");
	const [removed, setRemoved] = useState<readonly string[]>(removedAttachments);
	const [pendingLayout, setPendingLayout] = useState<{
		readonly after?: (template: Template) => Template;
	} | null>(null);
	const [notice, setNotice] = useState("");
	const blocks = isBlocks(draft.template);
	const files = Object.entries(attachments)
		.filter(([id]) => !removed.includes(id))
		.map(([, attachment]) => attachment.filename);
	const values = useMemo(() => exampleValues(variables), [variables]);
	const [status, setStatus] = useState<Status>({ state: "checking" });
	const [lastBody, setLastBody] = useState<Rendered | null>(null);
	const [isConfirming, setConfirming] = useState(false);
	const request = useRef(0);
	const isDirty =
		JSON.stringify([draft.template, draft.enabled, removed]) !==
		JSON.stringify([initial.current, enabled, removedAttachments]);

	// How many settings dialogs and popovers are open; checking waits until they all close.
	const [held, setHeld] = useState(0);
	const hold = useCallback((isHeld: boolean) => setHeld(count => count + (isHeld ? 1 : -1)), []);

	// The message the shown status is about, to tell whether it's caught up with the latest change.
	const checked = useRef<unknown>(null);

	const check = (template: Template): Promise<MessagePreview> =>
		preview({
			data: {
				csrfToken: workspace.csrfToken,
				template: JSON.stringify(template),
				variables: JSON.stringify(variables),
				values: JSON.stringify(values),
				format
			}
		}).catch((error: unknown) => ({
			status: "invalid" as const,
			message: error instanceof Error ? error.message : "Couldn't check the message.",
			path: []
		}));

	const show = (template: Template, result: MessagePreview) => {
		checked.current = template;
		setStatus(result);
		if (result.status === "ready" || result.status === "text") setLastBody(result);
	};

	// Checks the message with the bot's compiler once typing pauses. The last result stays up
	// meanwhile, so the footer doesn't flash "Checking…" on every key.
	useEffect(() => {
		if (draft.rawError || held > 0) return;

		const id = ++request.current;
		const template = draft.template;
		const timer = setTimeout(() => {
			void check(template).then(result => {
				if (id === request.current) show(template, result);
			});
		}, 500);

		return () => clearTimeout(timer);
		// check reads the same values listed here.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [
		draft.template,
		draft.rawError,
		held,
		values,
		variables,
		format,
		preview,
		workspace.csrfToken
	]);

	const applyLayout = (toBlocks: boolean, then?: (template: Template) => Template) => {
		const result = toBlocks ? convertToBlocks(draft.template) : toClassic(draft.template);

		draft.change(then ? then(result.template) : result.template);
		setNotice(
			result.dropped.length
				? `Components V2 turned ${toBlocks ? "on" : "off"}. These couldn't come along: ${result.dropped.join(", ")}. Undo brings them back.`
				: toBlocks
					? "Components V2 turned on. Your text and embeds are now components you can rearrange. Undo turns it back off."
					: "Components V2 turned off. Undo turns it back on."
		);
	};

	const switchLayout = (toBlocks: boolean, then?: (template: Template) => Template) => {
		if (toBlocks === blocks) {
			if (then) draft.change(then(draft.template));
		} else if (toBlocks) setPendingLayout({ after: then });
		else applyLayout(false, then);
	};

	const close = () => onOpenChange(false);
	const requestClose = () => (isDirty ? setConfirming(true) : close());
	// Settings check the latest message when they close, through refs so the check stays the same.
	const latestTemplate = useRef(draft.template);
	const latestCheck = useRef(check);
	const latestShow = useRef(show);

	useEffect(() => {
		latestTemplate.current = draft.template;
		latestCheck.current = check;
		latestShow.current = show;
	});

	const partChecks = useMemo(
		() => ({
			template: draft.template,
			check: async () => {
				const template = latestTemplate.current;
				const result = await latestCheck.current(template);

				latestShow.current(template, result);

				return result.status === "invalid"
					? {
							path: result.path,
							message: partProblemMessage(
								template,
								result.path,
								result.message
							)
						}
					: null;
			}
		}),
		[draft.template]
	);

	// Something left empty, such as a new condition, stays quiet until Done is pressed.
	const [showsUnfinished, setShowsUnfinished] = useState(false);
	const isUnfinished =
		"status" in status &&
		status.status === "invalid" &&
		unfinishedPart(draft.template, status.path) !== "";
	const canSave =
		!draft.rawError && "status" in status && (status.status !== "invalid" || isUnfinished);

	const save = async () => {
		let result = "status" in status ? status : null;

		// A change made since the last check is checked now, so nothing broken gets saved.
		if (checked.current !== draft.template || !result) {
			const template = draft.template;

			result = await check(template);
			show(template, result);
		}

		if (result.status === "invalid") {
			setShowsUnfinished(true);
			return;
		}

		onSave(draft.template as ResponseTemplate, draft.enabled, [...removed]);
		close();
	};

	const onKeyDown = (event: KeyboardEvent) => {
		if (!(event.ctrlKey || event.metaKey)) return;

		const key = event.key.toLowerCase();

		if (key === "z" && !event.shiftKey) {
			event.preventDefault();
			draft.undo();
		} else if (key === "y" || (key === "z" && event.shiftKey)) {
			event.preventDefault();
			draft.redo();
		}
	};

	return (
		<DialogContent
			showCloseButton={false}
			// It fills a phone's screen.
			className="h-[min(880px,calc(100dvh-2rem))] max-h-none max-sm:h-dvh max-sm:max-w-full max-sm:rounded-none max-sm:pt-[env(safe-area-inset-top)] max-sm:pb-[env(safe-area-inset-bottom)] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-visible rounded-[10px] border-0 bg-background p-0 shadow-[0_24px_64px_rgb(0_0_0/0.5)] sm:max-w-5xl"
			// Clicking outside would throw work away, so only Esc, the X, and the buttons close it.
			onInteractOutside={event => event.preventDefault()}
			// Radix only calls this when no popover is open on top, so Esc closes those first.
			onEscapeKeyDown={event => {
				event.preventDefault();
				if (isSuggesting()) return;
				if (isConfirming) setConfirming(false);
				else requestClose();
			}}
			onKeyDown={onKeyDown}
		>
			<HoldChecks value={hold}>
				<PartChecks value={partChecks}>
					<DialogTitle className="sr-only">{title}</DialogTitle>
					<DialogDescription className="sr-only">
						Edit the message on the canvas, in Raw, or check it in Preview.
					</DialogDescription>
					<header className="rounded-t-[10px] border-b border-white/[0.06] bg-card">
						<div className="flex">
							<TabStrip
								label="Message editor"
								// The selected tab fills the header's top corners, so it rounds with them.
								className="overflow-hidden rounded-tl-[10px] sm:rounded-tr-[10px]"
								tabs={MODES}
								value={mode}
								idPrefix="message-mode"
								onChange={setMode}
							/>
							<button
								type="button"
								aria-label="Close message editor"
								title="Close"
								className="grid w-13 shrink-0 place-items-center rounded-tr-[10px] border-l border-white/[0.06] text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground sm:absolute sm:top-1.5 sm:-right-12 sm:size-9 sm:rounded-full sm:border-0 sm:text-foreground sm:hover:bg-white/10"
								onClick={requestClose}
							>
								<X aria-hidden="true" className="size-5" />
							</button>
						</div>
						<div
							inert={mode !== "edit"}
							className={cn(
								"grid transition-[grid-template-rows,opacity] duration-200 ease-out-quint",
								mode === "edit"
									? "grid-rows-[1fr] opacity-100"
									: "grid-rows-[0fr] opacity-0"
							)}
						>
							<div className="flex min-h-0 overflow-hidden border-t border-white/[0.06]">
								<TabStrip
									label="Edit mode"
									tabs={EDIT_TABS}
									value={tab}
									idPrefix="message-tab"
									onChange={setTab}
								/>
								<HistoryButton
									label="Undo (Ctrl+Z)"
									disabled={!draft.canUndo}
									onClick={draft.undo}
								>
									<Undo2 aria-hidden="true" className="size-[18px]" />
								</HistoryButton>
								<HistoryButton
									label="Redo (Ctrl+Y)"
									disabled={!draft.canRedo}
									onClick={draft.redo}
								>
									<Redo2 aria-hidden="true" className="size-[18px]" />
								</HistoryButton>
							</div>
						</div>
					</header>

					<div
						id="message-panel"
						role="tabpanel"
						aria-labelledby={
							mode === "edit" ? `message-tab-${tab}` : "message-mode-preview"
						}
						className="min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain"
					>
						<div ref={panel} className="p-5 max-sm:p-4">
							{shown === "preview" ? (
								<PreviewTab
									status={status}
									lastBody={lastBody}
									rawError={draft.rawError}
								/>
							) : shown === "visual" ? (
								<div className="grid gap-4">
									{notice ? (
										<div
											role="status"
											className="flex items-start gap-3 rounded-[8px] bg-primary/10 px-4 py-3 text-[15px] ring-1 ring-primary/25 duration-200 animate-in fade-in slide-in-from-top-1"
										>
											<span className="min-w-0 flex-1">
												{notice}
											</span>
											<button
												type="button"
												aria-label="Dismiss"
												className="grid size-7 shrink-0 place-items-center rounded-[5px] text-muted-foreground transition-colors hover:bg-white/10 hover:text-foreground"
												onClick={() => setNotice("")}
											>
												<X
													aria-hidden="true"
													className="size-4"
												/>
											</button>
										</div>
									) : null}
									<Canvas
										template={draft.template}
										variables={variables}
										isText={isText}
										files={files}
										onChange={draft.change}
										onOpenRaw={() => setTab("raw")}
										onSwitchLayout={switchLayout}
									/>
									<AttachmentList
										attachments={attachments}
										removed={removed}
										onRemovedChange={setRemoved}
									/>
								</div>
							) : shown === "raw" ? (
								<RawTab
									raw={draft.raw}
									error={draft.rawError}
									onChange={draft.setRaw}
								/>
							) : (
								<VariablesTab variables={variables} />
							)}
						</div>
					</div>

					<footer className="flex flex-wrap items-center gap-x-5 gap-y-3 border-t border-white/[0.06] px-5 py-3.5 max-sm:px-4 max-sm:py-3">
						{allowDisable ? (
							<div className="flex items-center gap-1.5">
								<label className="flex items-center gap-2.5 text-[15px]">
									<Switch
										checked={draft.enabled}
										onCheckedChange={draft.setEnabled}
									/>
									Send this message
								</label>
								<HelpTip label="About sending this message">
									Turned off, Repaint never sends this message anywhere
									in your server: every command, log, or feature that
									uses it stays quiet. Whatever it reports on still
									happens, such as a ban still going through without its
									confirmation. Your wording is kept, so turning it back
									on picks up where you left off.
								</HelpTip>
							</div>
						) : null}
						{isText ? null : (
							<label
								className="flex items-center gap-2.5 text-[15px]"
								title="Stack Text Displays, Media Galleries, Containers, and Action Rows in any order."
							>
								<Switch
									checked={blocks}
									onCheckedChange={checked => switchLayout(checked)}
								/>
								Components V2
							</label>
						)}
						<StatusLine
							status={status}
							rawError={draft.rawError}
							template={draft.template}
							showsUnfinished={showsUnfinished}
						/>
						<div className="ml-auto flex items-center gap-2">
							{isConfirming ? (
								<div className="flex items-center gap-2 duration-150 animate-in fade-in slide-in-from-right-2">
									<span className="text-[15px]">
										Discard your changes?
									</span>
									<Button
										variant="secondary"
										className="rounded-[6px]"
										onClick={() => setConfirming(false)}
									>
										Keep editing
									</Button>
									<Button
										variant="destructive"
										className="rounded-[6px]"
										onClick={close}
									>
										Discard
									</Button>
								</div>
							) : (
								<>
									<Button
										variant="secondary"
										className="rounded-[6px]"
										onClick={requestClose}
									>
										Cancel
									</Button>
									{onReset ? (
										<Button
											variant="secondary"
											className="rounded-[6px]"
											onClick={() => {
												onReset();
												close();
											}}
										>
											Use default
										</Button>
									) : null}
									<Button
										className="rounded-[6px]"
										disabled={!canSave}
										onClick={() => void save()}
									>
										Done
									</Button>
								</>
							)}
						</div>
					</footer>

					<Dialog
						open={pendingLayout !== null}
						onOpenChange={open => !open && setPendingLayout(null)}
					>
						<DialogContent className="rounded-[10px] border-0 bg-card sm:max-w-md">
							<DialogTitle className="text-xl font-semibold">
								Turn on Components V2?
							</DialogTitle>
							<DialogDescription className="grid gap-2 text-[15.5px]">
								<span>
									You can stack Text Displays, Media Galleries,
									Containers, and Action Rows in any order. Your message
									text becomes a Text Display, and each embed becomes a
									Container with the same colour, text, and images.
								</span>
								<span>
									Turning it off later moves them back, but Separators,
									Files, and extra Media Gallery items can't come along.
									Undo always restores the message exactly.
								</span>
							</DialogDescription>
							<div className="flex justify-end gap-2">
								<Button
									variant="secondary"
									className="rounded-[6px]"
									onClick={() => setPendingLayout(null)}
								>
									Cancel
								</Button>
								<Button
									className="rounded-[6px]"
									onClick={() => {
										applyLayout(true, pendingLayout?.after);
										setPendingLayout(null);
									}}
								>
									Turn on Components V2
								</Button>
							</div>
						</DialogContent>
					</Dialog>
				</PartChecks>
			</HoldChecks>
		</DialogContent>
	);
}

/** The tabs in the order they sit, which sets the way a switch slides. */
const VIEW_ORDER = ["visual", "raw", "variables", "preview"];

/**
 * Switches tabs the way pages within a category switch: the old one slides out to the side, then
 * the new one slides in from the side it sits on. Returns the tab to draw, which follows the
 * chosen one once the old has left.
 */
function useSlide(view: string) {
	const [shown, setShown] = useState(view);
	const element = useRef<HTMLDivElement>(null);
	const current = useRef(view);

	useEffect(() => {
		const node = element.current;
		const previous = current.current;

		if (view === previous || !node) return;

		const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
		const direction = VIEW_ORDER.indexOf(view) < VIEW_ORDER.indexOf(previous) ? -1 : 1;
		let cancelled = false;
		let animation: Animation | undefined;

		const run = async () => {
			if (!still) {
				animation = node.animate(
					[
						{ opacity: 1, transform: "translateX(0)" },
						{ opacity: 0, transform: `translateX(${-direction * 16}px)` }
					],
					{ duration: 115, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" }
				);
				await animation.finished.catch(() => undefined);
			}

			if (cancelled) return;

			current.current = view;
			flushSync(() => setShown(view));
			animation?.cancel();

			if (!still)
				animation = node.animate(
					[
						{ opacity: 0, transform: `translateX(${direction * 22}px)` },
						{ opacity: 1, transform: "translateX(0)" }
					],
					{ duration: 215, easing: "cubic-bezier(.16, 1, .3, 1)" }
				);
		};

		void run();

		return () => {
			cancelled = true;
			animation?.cancel();
		};
	}, [view]);

	return [shown, element] as const;
}

function HistoryButton({
	label,
	disabled,
	onClick,
	children
}: {
	readonly label: string;
	readonly disabled?: boolean;
	readonly onClick: () => void;
	readonly children: ReactNode;
}) {
	return (
		<button
			type="button"
			aria-label={label}
			title={label}
			disabled={disabled}
			className="grid w-13 shrink-0 place-items-center border-l border-white/[0.06] text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
			onClick={onClick}
		>
			{children}
		</button>
	);
}

/**
 * A strip of tabs that fills its row, each an equal cell, as in the punishment dialog.
 */
function TabStrip<T extends string>({
	label,
	tabs,
	value,
	idPrefix,
	className,
	onChange
}: {
	readonly label: string;
	readonly className?: string;
	readonly tabs: readonly (readonly [T, string])[];
	readonly value: T;
	readonly idPrefix: string;
	readonly onChange: (value: T) => void;
}) {
	return (
		<div
			role="tablist"
			aria-label={label}
			className={cn("grid flex-1 auto-cols-fr grid-flow-col", className)}
		>
			{tabs.map(([tab, text]) => (
				<button
					key={tab}
					type="button"
					role="tab"
					id={`${idPrefix}-${tab}`}
					aria-selected={value === tab}
					aria-controls="message-panel"
					className="min-h-11 border-white/[0.06] px-3.5 text-[15px] font-medium text-muted-foreground transition-colors not-first:border-l hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-ring aria-selected:bg-control-hover aria-selected:text-foreground"
					onClick={() => onChange(tab)}
				>
					{text}
				</button>
			))}
		</div>
	);
}

/**
 * Whether the message works, as the bot's compiler sees it.
 */
function StatusLine({
	status,
	rawError,
	template,
	showsUnfinished
}: {
	readonly status: Status;
	readonly rawError: string;
	readonly template: Template;
	readonly showsUnfinished: boolean;
}) {
	const unfinished =
		"status" in status && status.status === "invalid"
			? unfinishedPart(template, status.path)
			: "";
	if (unfinished && !showsUnfinished) return <p role="status" aria-live="polite" />;

	const [tone, text] = rawError
		? (["muted", "Raw isn't valid JSON yet"] as const)
		: !("status" in status)
			? (["muted", "Checking…"] as const)
			: unfinished
				? (["muted", unfinished] as const)
				: status.status === "invalid"
					? ([
							"error",
							`${status.path.length ? `${describePath(status.path)}: ` : ""}${status.message}`
						] as const)
					: status.status === "skipped"
						? (["muted", "Sends nothing as it is"] as const)
						: status.status === "ready" && status.shortened
							? ([
									"warning",
									"Works, but some text runs past Discord's limit and gets cut"
								] as const)
							: (["valid", "Ready to send"] as const);

	return (
		<p
			role="status"
			aria-live="polite"
			className={cn(
				"flex min-w-0 items-center gap-2 text-[14.5px]",
				tone === "error"
					? "text-destructive"
					: tone === "warning"
						? "text-warning"
						: "text-muted-foreground"
			)}
		>
			<span
				aria-hidden="true"
				className={cn(
					"size-2 shrink-0 rounded-full",
					tone === "error"
						? "bg-destructive"
						: tone === "warning"
							? "bg-warning"
							: tone === "valid"
								? "bg-success"
								: "animate-pulse bg-subtle"
				)}
			/>
			<span className="min-w-0 truncate" title={text}>
				{text}
			</span>
		</p>
	);
}

function RawTab({
	raw,
	error,
	onChange
}: {
	readonly raw: string;
	readonly error: string;
	readonly onChange: (raw: string) => void;
}) {
	return (
		<div className="grid gap-2">
			<textarea
				aria-label="Message JSON"
				aria-invalid={error ? true : undefined}
				spellCheck={false}
				value={raw}
				className="min-h-[520px] w-full resize-none rounded-[8px] bg-card p-4 font-mono text-[14px] leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:ring-2 aria-invalid:ring-destructive"
				onChange={event => onChange(event.target.value)}
				onKeyDown={event => {
					// Tab indents instead of leaving the box.
					if (event.key !== "Tab" || event.shiftKey) return;
					event.preventDefault();

					const element = event.currentTarget;

					insertText(
						element,
						element.selectionStart,
						element.selectionEnd,
						"  ",
						onChange
					);
				}}
			/>
			{error ? (
				<p role="alert" className="text-[15px] text-destructive animate-in fade-in">
					{error}
				</p>
			) : null}
		</div>
	);
}

function PreviewTab({
	status,
	lastBody,
	rawError
}: {
	readonly status: Status;
	readonly lastBody: Rendered | null;
	readonly rawError: string;
}) {
	const problem =
		rawError || ("status" in status && status.status === "invalid" ? status.message : "");

	return (
		<div className="grid gap-3">
			<p className="text-[14.5px] text-muted-foreground">
				Filled in with the examples from Variables. Buttons and menus are drawn but
				don't do anything here.
			</p>
			{problem ? (
				<p
					role="alert"
					className="rounded-[8px] bg-destructive/10 px-4 py-3 text-[15px] text-destructive ring-1 ring-destructive/30"
				>
					{problem}
					{lastBody ? " Showing the last version that worked." : ""}
				</p>
			) : null}
			{"status" in status && status.status === "skipped" && !problem ? (
				<p className="rounded-[8px] bg-card px-4 py-6 text-center text-[15px] text-muted-foreground">
					With these examples, the message is empty, so nothing is sent.
				</p>
			) : lastBody ? (
				<div className={cn("transition-opacity duration-150", problem && "opacity-50")}>
					{lastBody.status === "text" ? (
						<pre className="overflow-x-auto rounded-[8px] bg-card p-4 font-mono text-[14px] leading-relaxed whitespace-pre-wrap">
							{lastBody.text}
						</pre>
					) : (
						<DiscordPreview body={lastBody.body} />
					)}
				</div>
			) : !problem ? (
				<p className="px-4 py-6 text-center text-[15px] text-muted-foreground">
					Rendering…
				</p>
			) : null}
		</div>
	);
}

/**
 * The built-in files the bot sends with the message, each with a switch.
 */
function AttachmentList({
	attachments,
	removed,
	onRemovedChange
}: {
	readonly attachments: Readonly<Record<string, ResponseAttachmentDefinition>>;
	readonly removed: readonly string[];
	readonly onRemovedChange: (removed: readonly string[]) => void;
}) {
	const entries = Object.entries(attachments);

	if (!entries.length) return null;

	return (
		<section
			aria-label="Files"
			className="divide-y divide-white/[0.06] rounded-[8px] bg-card px-4"
		>
			{entries.map(([id, attachment]) => (
				<label key={id} className="flex items-center gap-4 py-3.5">
					<FileText aria-hidden="true" className="size-5 shrink-0 text-lilac" />
					<span className="grid min-w-0 flex-1 gap-0.5">
						<span className="text-[15.5px] font-semibold">
							{attachment.label}
						</span>
						<span className="text-[14.5px] text-muted-foreground">
							{attachment.description}
						</span>
					</span>
					<Switch
						checked={!removed.includes(id)}
						onCheckedChange={checked =>
							onRemovedChange(
								checked
									? removed.filter(entry => entry !== id)
									: [...removed, id]
							)
						}
					/>
				</label>
			))}
		</section>
	);
}
