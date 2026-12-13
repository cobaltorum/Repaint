import type { ResponseVariableDefinitions } from "@repaint/responses";
// The actions alone, without the compiler and the bot code behind the package's main entry.
import {
	RESPONSE_ACTIONS,
	getResponseAction,
	type ResponseActionPlacement
} from "@repaint/responses/actions";
import {
	ArrowDown,
	ArrowUp,
	Box,
	ChevronDown,
	ChevronsUpDown,
	Copy,
	Ellipsis,
	ExternalLink,
	FileText,
	GitBranch,
	ImagePlus,
	Images,
	PanelRight,
	PanelTop,
	Plus,
	RectangleHorizontal,
	Repeat,
	SeparatorHorizontal,
	Settings2,
	Trash2,
	Type
} from "lucide-react";
import {
	createContext,
	useContext,
	useRef,
	useState,
	type ComponentProps,
	type ReactNode
} from "react";

import { Button } from "@/components/ui/Button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/Dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/Popover";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { cn } from "@/lib/Utils";
import { Issue, NUMBER_INPUT, Select, TEXT_INPUT } from "@/pages/commands/editor/Fields";

import {
	BLOCK_CATALOG,
	blockChoices,
	copyBlock,
	countComponents,
	createBlock,
	createComponent,
	isBlocks,
	slug,
	unwrap,
	type BlockKind
} from "./Blocks";
import { BUTTON_STYLES, DISCORD, Picture } from "./DiscordMessage";
import {
	AnimatedList,
	CanvasText,
	LogicControls,
	LogicEntry,
	PopoverText,
	Disclosure,
	RawNote,
	Reveal,
	Segments,
	innerPath,
	isLogicProblem,
	ShownProblem,
	usePartCheck,
	useHoldChecks,
	useVersion,
	scopeAt,
	type CanvasContext
} from "./Parts";
import { isSuggesting, useSuggest } from "./Suggest";
import {
	colorToHex,
	getAt,
	hexToColor,
	isObject,
	isWithin,
	logicKind,
	moveAt,
	setAt,
	type Template,
	type TemplatePath
} from "./Template";

/** Discord's limit on components in a message, counting everything nested. */
const MAX_PARTS = 40;

const BLOCK_ICONS: Record<BlockKind, typeof Type> = {
	text_display: Type,
	section: PanelRight,
	media_gallery: Images,
	container: Box,
	separator: SeparatorHorizontal,
	file: FileText,
	embed: PanelTop,
	button: RectangleHorizontal,
	string_select: ChevronsUpDown
};

const SELECT_TYPES = [3, 5, 6, 7, 8];

/** Whether a settings dialog shows its problems yet; only after its Done is pressed. */
const ShowsProblems = createContext(false);

/**
 * Names a component the way people think of it.
 */
function componentTitle(value: unknown): string {
	const component = unwrap(value);
	const type = isObject(component) ? component.type : undefined;

	if (type === 1 && isObject(component)) {
		const first = unwrap(
			Array.isArray(component.components) ? component.components[0] : null
		);

		if (isObject(first) && SELECT_TYPES.includes(Number(first.type)))
			return componentTitle(first);
	}

	return (
		{
			1: "Action Row",
			2: "Button",
			3: "String Select",
			5: "User Select",
			6: "Role Select",
			7: "Mentionable Select",
			8: "Channel Select",
			9: "Section",
			10: "Text Display",
			11: "Thumbnail",
			12: "Media Gallery",
			13: "File",
			14: "Separator",
			17: "Container"
		}[Number(type)] ?? "Component"
	);
}

/**
 * Adds a part to the end of a list, starting the list when there isn't one.
 */
function addPart(
	template: Template,
	listPath: TemplatePath,
	kind: BlockKind,
	files: readonly string[]
): Template {
	if (kind === "embed") {
		const embeds = Array.isArray(template.embeds) ? template.embeds : [];

		return setAt(
			template,
			["embeds"],
			[...embeds, createBlock("embed", template)]
		) as Template;
	}

	const list = getAt(template, listPath);

	return setAt(template, listPath, [
		...(Array.isArray(list) ? list : []),
		createBlock(kind, template, files)
	]) as Template;
}

/**
 * The Add button and its menu of parts, with a note on the ones that need the advanced layout.
 */
export function AddPartMenu({
	context,
	listPath,
	label = "Add"
}: {
	readonly context: CanvasContext;
	readonly listPath: TemplatePath;
	readonly label?: string;
}) {
	const [isOpen, setOpen] = useState(false);
	const { template, files } = context;
	const choices = blockChoices(template, listPath, files);
	const here = choices.filter(choice => !choice.switches);
	const switching = choices.filter(choice => choice.switches);

	const pick = (kind: BlockKind, switches: boolean) => {
		setOpen(false);
		if (switches)
			context.onSwitchLayout(true, next => addPart(next, ["components"], kind, files));
		else context.onChange(addPart(template, listPath, kind, files));
	};

	const item = (choice: (typeof choices)[number]) => {
		const info = BLOCK_CATALOG[choice.kind];
		const Icon = BLOCK_ICONS[choice.kind];

		return (
			<button
				key={choice.kind}
				type="button"
				disabled={Boolean(choice.disabled)}
				className="flex items-start gap-3 rounded-[6px] p-2.5 text-left transition-colors hover:bg-control-hover focus-visible:bg-control-hover focus-visible:outline-none disabled:opacity-45 disabled:hover:bg-transparent"
				onClick={() => pick(choice.kind, choice.switches)}
			>
				<span className="grid size-9 shrink-0 place-items-center rounded-[6px] bg-card text-lilac">
					<Icon aria-hidden="true" className="size-[18px]" />
				</span>
				<span className="grid min-w-0 gap-0.5">
					<span className="text-[15px] font-semibold">{info.label}</span>
					<span className="text-[13.5px] text-muted-foreground">
						{choice.disabled || info.description}
					</span>
				</span>
			</button>
		);
	};

	return (
		<Popover open={isOpen} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<button
					type="button"
					className="inline-flex h-9 items-center gap-1.5 rounded-[5px] border border-dashed border-white/15 px-3 text-[14.5px] text-[#b5bac1] transition-colors hover:border-white/30 hover:bg-white/[0.04] hover:text-white data-[state=open]:border-white/30 data-[state=open]:text-white"
				>
					<Plus aria-hidden="true" className="size-4" />
					{label}
				</button>
			</PopoverTrigger>
			<PopoverContent
				align="start"
				sideOffset={6}
				collisionPadding={12}
				className="grid max-h-[var(--radix-popover-content-available-height)] w-[min(560px,calc(100vw-32px))] gap-2 overflow-y-auto rounded-[8px] border-0 bg-secondary p-2 shadow-[0_16px_40px_rgb(0_0_0/0.55)]"
			>
				<div className="grid gap-1 sm:grid-cols-2">{here.map(item)}</div>
				{switching.length ? (
					<>
						<p className="mx-2.5 mt-1 border-t border-white/[0.06] pt-3 text-[14px] text-muted-foreground">
							These need Components V2. Adding one turns it on, which you can
							undo.
						</p>
						<div className="grid gap-1 sm:grid-cols-2">{switching.map(item)}</div>
					</>
				) : null}
			</PopoverContent>
		</Popover>
	);
}

/**
 * A list of components: rows of buttons in a classic message, or the blocks of an advanced one.
 */
export function ComponentList({
	context,
	listPath
}: {
	readonly context: CanvasContext;
	readonly listPath: TemplatePath;
}) {
	const list = getAt(context.template, listPath);

	if (list === undefined) return null;
	if (!Array.isArray(list))
		return (
			<RawNote onOpenRaw={context.onOpenRaw}>
				These parts are made by a condition or repeat.
			</RawNote>
		);

	return (
		<AnimatedList
			items={list}
			className="gap-1"
			onRemoved={index =>
				context.onChange(
					setAt(context.template, [...listPath, index], undefined) as Template
				)
			}
		>
			{(index, remove) => (
				<BlockFrame
					context={context}
					path={[...listPath, index]}
					count={list.length}
					onRemove={remove}
				/>
			)}
		</AnimatedList>
	);
}

/**
 * One block on the canvas: its outline and tools on hover, its settings, and the block itself.
 */
function BlockFrame({
	context,
	path,
	count,
	onRemove
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly count: number;
	readonly onRemove: () => void;
}) {
	const [isOpen, setOpen] = useState(false);
	const { template, onChange } = context;
	const index = Number(path.at(-1));
	const listPath = path.slice(0, -1);
	const value = getAt(template, path);
	const title = componentTitle(value);
	const parts = countComponents(template.components);

	return (
		// Tools show for the innermost block under the pointer, so a Container's blocks don't all
		// light up at once; fields inside a block don't take them over.
		<div
			data-hover-zone="block"
			className="relative rounded-[6px] p-1 ring-1 ring-transparent transition-shadow duration-150 [&:focus-within:not(:has([data-hover-zone=block]:focus-within))]:ring-white/[0.08] [&:hover:not(:has([data-hover-zone=block]:hover))]:ring-white/[0.1]"
		>
			<div className="absolute -top-3.5 right-2 z-10 flex rounded-[6px] bg-[#232428] p-0.5 opacity-0 shadow-[0_4px_12px_rgb(0_0_0/0.4)] transition-opacity duration-150 [[data-hover-zone=block]:hover:not(:has([data-hover-zone=block]:hover))>&]:opacity-100 [[data-hover-zone=block]:focus-within:not(:has([data-hover-zone=block]:focus-within))>&]:opacity-100 has-[[data-state=open]]:opacity-100">
				<ToolButton label={`${title} settings`} onClick={() => setOpen(true)}>
					<Settings2 aria-hidden="true" className="size-4" />
				</ToolButton>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<ToolButton label={`More for ${title.toLowerCase()}`}>
							<Ellipsis aria-hidden="true" className="size-4" />
						</ToolButton>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="min-w-48">
						<DropdownMenuItem
							disabled={index === 0}
							onSelect={() =>
								onChange(moveAt(template, listPath, index, index - 1))
							}
						>
							<ArrowUp aria-hidden="true" />
							Move up
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={index === count - 1}
							onSelect={() =>
								onChange(moveAt(template, listPath, index, index + 1))
							}
						>
							<ArrowDown aria-hidden="true" />
							Move down
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={parts + countComponents(value) > MAX_PARTS}
							onSelect={() => {
								const list = getAt(template, listPath) as unknown[];

								onChange(
									setAt(template, listPath, [
										...list.slice(0, index + 1),
										copyBlock(value, template),
										...list.slice(index + 1)
									]) as Template
								);
							}}
						>
							<Copy aria-hidden="true" />
							Duplicate
						</DropdownMenuItem>
						<DropdownMenuItem onSelect={() => setOpen(true)}>
							<GitBranch aria-hidden="true" />
							When it shows…
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem variant="destructive" onSelect={onRemove}>
							<Trash2 aria-hidden="true" />
							Remove
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			<LogicEntry context={context} path={path} noun={`this ${title.toLowerCase()}`}>
				{inner => (
					<ComponentView
						context={context}
						path={inner}
						onOpenSettings={() => setOpen(true)}
					/>
				)}
			</LogicEntry>
			<ComponentSettings
				context={context}
				path={path}
				open={isOpen}
				onOpenChange={setOpen}
				onRemove={onRemove}
			/>
		</div>
	);
}

function ToolButton({
	label,
	children,
	...props
}: { readonly label: string; readonly children: ReactNode } & Omit<
	ComponentProps<"button">,
	"children"
>) {
	return (
		<button
			type="button"
			aria-label={label}
			title={label}
			className="grid size-7 place-items-center rounded-[4px] text-[#b5bac1] transition-colors hover:bg-white/[0.08] hover:text-white data-[state=open]:bg-white/[0.1] data-[state=open]:text-white"
			{...props}
		>
			{children}
		</button>
	);
}

/**
 * A component drawn the way Discord shows it. Text is typed in place; anything else opens its
 * settings when clicked.
 */
function ComponentView({
	context,
	path,
	onOpenSettings
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly onOpenSettings: () => void;
}) {
	const value = getAt(context.template, path);

	if (!isObject(value))
		return <RawNote onOpenRaw={context.onOpenRaw}>This part is written in Raw.</RawNote>;

	switch (value.type) {
		case 1:
			return <RowView context={context} path={path} onOpenSettings={onOpenSettings} />;
		case 10:
			return (
				<CanvasText
					context={context}
					path={[...path, "content"]}
					label="Text"
					placeholder="Write something…"
					limit={4_000}
					multiline
					className="text-[15.5px]"
				/>
			);
		case 9:
			return <SectionView context={context} path={path} />;
		case 12: {
			const items = Array.isArray(value.items) ? value.items : [];

			return (
				<button
					type="button"
					aria-label="Edit Media Gallery"
					className={cn(
						"grid w-full max-w-[520px] min-w-0 grid-cols-[minmax(0,1fr)] gap-1 rounded-[8px] text-left [overflow-wrap:anywhere]",
						items.length > 1 && "grid-cols-2"
					)}
					onClick={onOpenSettings}
				>
					{(items.length ? items : [{}]).map((item, index) => (
						<Tile
							key={index}
							url={getAt(unwrap(item), ["media", "url"])}
							label="Add an image link"
							tall={items.length <= 1}
						/>
					))}
				</button>
			);
		}
		case 13: {
			const url = getAt(value, ["file", "url"]);

			return (
				<button
					type="button"
					aria-label="Edit File"
					className="flex h-14 w-full max-w-[400px] items-center gap-2 rounded-[8px] border border-black/30 bg-[#2b2d31] px-3 text-left text-[14px] transition-colors hover:border-white/20"
					onClick={onOpenSettings}
				>
					<FileText aria-hidden="true" className="size-6 text-[#949ba4]" />
					{typeof url === "string"
						? url.replace("attachment://", "") || "Choose a file"
						: "Chosen by a condition"}
				</button>
			);
		}
		case 14:
			return (
				<button
					type="button"
					aria-label="Edit Separator"
					className={cn(
						"block w-full rounded-[4px] transition-colors hover:bg-white/[0.03]",
						value.spacing === 2 ? "py-4" : "py-2"
					)}
					onClick={onOpenSettings}
				>
					<span
						className={cn(
							"block border-t",
							value.divider === false
								? "border-dashed border-white/10"
								: "border-white/[0.12]"
						)}
					/>
				</button>
			);
		case 17: {
			const accent = colorToHex(value.accent_color);

			return (
				<div
					className={cn(
						"grid max-w-[560px] min-w-0 grid-cols-[minmax(0,1fr)] gap-2 [overflow-wrap:anywhere] rounded-[8px] border border-white/[0.06] p-3",
						DISCORD.embed
					)}
					style={accent ? { borderLeft: `4px solid ${accent}` } : undefined}
				>
					<ComponentList context={context} listPath={[...path, "components"]} />
					{Array.isArray(value.components) ? (
						<div>
							<AddPartMenu
								context={context}
								listPath={[...path, "components"]}
								label="Add to Container"
							/>
						</div>
					) : null}
				</div>
			);
		}
		default:
			return (
				<button
					type="button"
					className="text-[14px] text-[#c9cdfb] hover:underline"
					onClick={onOpenSettings}
				>
					{componentTitle(value)} · Edit settings
				</button>
			);
	}
}

/** A picture in a gallery or beside text, or an empty tile asking for one. */
function Tile({
	url,
	label,
	tall = false
}: {
	readonly url: unknown;
	readonly label: string;
	readonly tall?: boolean;
}) {
	const isVariable = typeof url === "string" && url.includes("${");

	return url && !isVariable ? (
		<Picture
			src={url}
			alt=""
			className={cn(
				"w-full rounded-[4px] object-cover",
				tall ? "max-h-72" : "aspect-square"
			)}
		/>
	) : (
		<span
			className={cn(
				"grid w-full place-items-center gap-1 rounded-[4px] border border-dashed border-white/15 bg-black/15 p-3 text-center text-[13px] transition-colors hover:border-white/30",
				tall ? "h-36" : "aspect-square",
				DISCORD.muted
			)}
		>
			<ImagePlus aria-hidden="true" className="size-5" />
			{isVariable ? "From a variable" : label}
		</span>
	);
}

/**
 * A row of buttons, each opening its own settings, or a dropdown.
 */
function RowView({
	context,
	path,
	onOpenSettings
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly onOpenSettings: () => void;
}) {
	const { template, onChange } = context;
	const childrenPath = [...path, "components"];
	const children = getAt(template, childrenPath);

	if (!Array.isArray(children))
		return <RawNote onOpenRaw={context.onOpenRaw}>This row is made by a repeat.</RawNote>;

	const first = unwrap(children[0]);

	if (isObject(first) && SELECT_TYPES.includes(Number(first.type)))
		return (
			<button
				type="button"
				aria-label="Edit select"
				className={cn(
					"flex h-10 w-full max-w-[400px] items-center justify-between gap-3 rounded-[8px] border border-black/30 bg-[#1e1f22] px-3 text-left text-[14px] transition-colors hover:border-white/20",
					first.disabled === true && "opacity-50"
				)}
				onClick={onOpenSettings}
			>
				<span className="truncate text-[#949ba4]">
					{typeof first.placeholder === "string" && first.placeholder
						? first.placeholder
						: "Make a selection"}
				</span>
				<span className="flex shrink-0 items-center gap-2 text-[12.5px] text-[#949ba4]">
					{first.type === 3
						? `${Array.isArray(first.options) ? first.options.length : "Repeated"} ${Array.isArray(first.options) && first.options.length === 1 ? "option" : "options"}`
						: { 5: "Members", 6: "Roles", 7: "Members and roles", 8: "Channels" }[
								Number(first.type)
							]}
					<ChevronDown aria-hidden="true" className="size-4" />
				</span>
			</button>
		);

	const canAdd = children.length < 5 && countComponents(template.components) < MAX_PARTS;

	return (
		<div className="flex flex-wrap items-center gap-2">
			{children.map((_, index) => (
				<ButtonChip
					key={index}
					context={context}
					path={[...childrenPath, index]}
					onRemove={() => {
						const next = setAt(
							template,
							[...childrenPath, index],
							undefined
						) as Template;

						// A row can't be empty, so the last button takes its row with it.
						onChange(
							children.length === 1
								? (setAt(template, path, undefined) as Template)
								: next
						);
					}}
				/>
			))}
			{canAdd ? (
				<button
					type="button"
					aria-label="Add a Button"
					title="Add a Button"
					className="grid size-8 place-items-center rounded-[8px] border border-dashed border-white/15 text-[#949ba4] transition-colors hover:border-white/30 hover:text-white"
					onClick={() =>
						onChange(
							setAt(template, childrenPath, [
								...children,
								createComponent(2, template)
							]) as Template
						)
					}
				>
					<Plus aria-hidden="true" className="size-4" />
				</button>
			) : null}
		</div>
	);
}

/** A button's emoji as people type it: the emoji itself, or a server emoji like <:name:123>. */
export function emojiText(emoji: unknown): string {
	if (typeof emoji === "string") return emoji;
	if (!isObject(emoji)) return "";
	if (emoji.id)
		return `<${emoji.animated ? "a" : ""}:${String(emoji.name ?? "")}:${String(emoji.id)}>`;

	return typeof emoji.name === "string" ? emoji.name : "";
}

/** Reads typed emoji back into Discord's shape, or nothing when it's empty. */
export function parseEmoji(text: string): Template | undefined {
	const trimmed = text.trim();
	const custom = /^<(a?):(\w+):(\d{17,20})>$/.exec(trimmed);

	if (custom)
		return { name: custom[2], id: custom[3], ...(custom[1] ? { animated: true } : {}) };
	if (/^\d{17,20}$/.test(trimmed)) return { id: trimmed };

	return trimmed ? { name: trimmed } : undefined;
}

/**
 * A button drawn as Discord does. Clicking it opens its settings.
 */
function ButtonChip({
	context,
	path,
	onRemove
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly onRemove: () => void;
}) {
	const [isOpen, setOpen] = useState(false);
	const raw = getAt(context.template, path);
	const value = unwrap(raw);
	const kind = logicKind(raw);
	const button = isObject(value) ? value : {};
	const style = Number(button.style) || 1;
	const label = typeof button.label === "string" ? button.label : "";
	const emoji = emojiText(button.emoji);
	const action =
		typeof button.$action === "string" ? getResponseAction(button.$action) : undefined;

	return (
		<>
			<button
				type="button"
				aria-label={`Edit button ${label || "without a label"}`}
				title={action ? `Runs: ${action.label}` : "Edit button"}
				className={cn(
					"inline-flex h-8 max-w-60 items-center gap-1.5 rounded-[8px] px-4 text-[14px] font-medium transition-[filter] hover:brightness-110",
					BUTTON_STYLES[style] ?? BUTTON_STYLES[2],
					button.disabled === true && "opacity-50"
				)}
				onClick={() => setOpen(true)}
			>
				{kind === "condition" ? (
					<GitBranch aria-label="Only shows sometimes" className="size-3.5" />
				) : null}
				{kind === "loop" ? (
					<Repeat aria-label="Repeats for each item" className="size-3.5" />
				) : null}
				{emoji && !emoji.startsWith("<") ? <span>{emoji}</span> : null}
				<span className="truncate">{label || (emoji ? "" : "Button")}</span>
				{style === 5 ? (
					<ExternalLink aria-hidden="true" className="size-3.5 shrink-0" />
				) : null}
			</button>
			<ComponentSettings
				context={context}
				path={path}
				open={isOpen}
				onOpenChange={setOpen}
				onRemove={onRemove}
			/>
		</>
	);
}

/**
 * Text with a picture or a button beside it.
 */
function SectionView({
	context,
	path
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
}) {
	const [isOpen, setOpen] = useState(false);
	const { template, onChange } = context;
	const value = getAt(template, path) as Template;
	const texts = Array.isArray(value.components) ? value.components : [];
	const accessory = unwrap(value.accessory);
	const isButton = isObject(accessory) && accessory.type === 2;

	return (
		<div className="flex items-start gap-4">
			<div className="grid min-w-0 flex-1 gap-1">
				{texts.map((_, index) => (
					<div key={index} className="flex items-start gap-1">
						<div className="min-w-0 flex-1">
							<CanvasText
								context={context}
								path={[...path, "components", index, "content"]}
								label={`Text Display ${index + 1}`}
								placeholder="Write something…"
								limit={4_000}
								multiline
								className="text-[15.5px]"
							/>
						</div>
						{texts.length > 1 ? (
							<button
								type="button"
								aria-label={`Remove Text Display ${index + 1}`}
								className="grid size-7 shrink-0 place-items-center rounded-[4px] text-[#949ba4] transition-colors hover:bg-white/[0.08] hover:text-white"
								onClick={() =>
									onChange(
										setAt(
											template,
											[...path, "components", index],
											undefined
										) as Template
									)
								}
							>
								<Trash2 aria-hidden="true" className="size-3.5" />
							</button>
						) : null}
					</div>
				))}
				{texts.length < 3 ? (
					<button
						type="button"
						className="inline-flex w-fit items-center gap-1.5 rounded-[4px] px-1.5 py-1 text-[13.5px] text-[#949ba4] transition-colors hover:bg-white/[0.06] hover:text-white"
						onClick={() =>
							onChange(
								setAt(
									template,
									[...path, "components"],
									[...texts, { type: 10, content: "" }]
								) as Template
							)
						}
					>
						<Plus aria-hidden="true" className="size-3.5" />
						Add Text Display
					</button>
				) : null}
			</div>
			{isButton ? (
				<ButtonChip
					context={context}
					path={[...path, "accessory"]}
					onRemove={() =>
						onChange(
							setAt(template, [...path, "accessory"], {
								type: 11,
								media: { url: "" }
							}) as Template
						)
					}
				/>
			) : (
				<>
					<button
						type="button"
						aria-label="Edit Thumbnail"
						className="w-[84px] shrink-0"
						onClick={() => setOpen(true)}
					>
						<Tile
							url={getAt(accessory, ["media", "url"])}
							label="Add a Thumbnail"
						/>
					</button>
					<ComponentSettings
						context={context}
						path={[...path, "accessory"]}
						open={isOpen}
						onOpenChange={setOpen}
					/>
				</>
			)}
		</div>
	);
}

/**
 * The settings for one component in a dialog: when it shows, then what it is.
 */
function ComponentSettings({
	context,
	path,
	open,
	onOpenChange,
	onRemove
}: {
	readonly context: CanvasContext;
	/** The component, or the condition or repeat around it. */
	readonly path: TemplatePath;
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly onRemove?: () => void;
}) {
	const raw = getAt(context.template, path);
	const version = useVersion(context.template, path, 24);
	const inner = version.path;
	const value = getAt(context.template, inner);
	const title = componentTitle(raw);
	const isEntry = typeof path.at(-1) === "number";
	// Problems show once closing is tried, not while settings are half made.
	const [showsProblems, setShowsProblems] = useState(false);
	const select = selectIn(context.template, inner);
	const problem = select ? selectProblem(select) : "";
	// The dialog's own settings: its condition or repeat, and the component itself apart from
	// what's typed on the message or has its own settings.
	const part = usePartCheck(
		found =>
			isLogicProblem(found, path) ||
			(isWithin(found, inner) &&
				!["components", "content"].includes(String(found[inner.length])))
	);
	const partProblem = part.problem;

	useHoldChecks(open);

	const changeOpen = (next: boolean) => {
		if (next) {
			part.clear();
			onOpenChange(true);
		} else if (problem) setShowsProblems(true);
		else
			void part.tryClose(() => {
				setShowsProblems(false);
				onOpenChange(false);
			});
	};

	return (
		<Dialog open={open} onOpenChange={changeOpen}>
			<DialogContent
				showCloseButton={false}
				className="max-h-[calc(100dvh-4rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-[10px] border-0 bg-background p-0 shadow-[0_24px_64px_rgb(0_0_0/0.5)] sm:max-w-xl"
				// Esc closes an open suggestion list first.
				onEscapeKeyDown={event => {
					if (isSuggesting()) event.preventDefault();
				}}
			>
				<div className="grid gap-1 border-b border-white/[0.06] px-5 py-4">
					<DialogTitle className="text-[18px] font-semibold">{title}</DialogTitle>
					<DialogDescription className="text-[15px]">
						Changes show on the message as you make them, and Undo takes them
						back.
					</DialogDescription>
				</div>
				<div className="flex flex-col gap-6 overflow-y-auto overscroll-contain px-5 py-5">
					<ShownProblem value={partProblem}>
						{isEntry && raw !== undefined ? (
							<Section title="When it shows">
								<LogicControls
									context={context}
									path={path}
									noun={`this ${title.toLowerCase()}`}
								/>
							</Section>
						) : null}
						{version.picker}
						{isObject(value) ? (
							<ShowsProblems value={showsProblems}>
								<TypeSettings
									context={context}
									path={inner}
									value={value}
								/>
							</ShowsProblems>
						) : null}
					</ShownProblem>
					<Reveal
						isOpen={Boolean(partProblem) && partProblem?.path.at(-1) !== "$if"}
						gap={24}
					>
						{partProblem ? <Issue>{partProblem.message}</Issue> : null}
					</Reveal>
				</div>
				<div className="flex items-center gap-2 border-t border-white/[0.06] px-5 py-3.5">
					{onRemove ? (
						<Button
							variant="ghost"
							className="rounded-[6px] text-destructive hover:bg-destructive/10 hover:text-destructive"
							onClick={() => {
								onOpenChange(false);
								onRemove();
							}}
						>
							<Trash2 aria-hidden="true" />
							Remove
						</Button>
					) : null}
					<Button
						className="ml-auto rounded-[6px] shadow-none active:translate-y-0"
						onClick={() => changeOpen(false)}
					>
						Done
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
	return (
		<section className="flex flex-col gap-3">
			<h3 className="text-[15.5px] font-semibold text-muted-foreground">{title}</h3>
			{children}
		</section>
	);
}

function Toggle({
	label,
	description,
	checked,
	onChange
}: {
	readonly label: string;
	readonly description?: string;
	readonly checked: boolean;
	readonly onChange: (checked: boolean) => void;
}) {
	return (
		<label className="flex items-center justify-between gap-4">
			<span className="grid gap-0.5">
				<span className="text-[15px] font-medium">{label}</span>
				{description ? (
					<span className="text-[14px] text-muted-foreground">{description}</span>
				) : null}
			</span>
			<Switch checked={checked} onCheckedChange={onChange} />
		</label>
	);
}

function Hint({ children }: { readonly children: ReactNode }) {
	return <p className="text-[14px] text-muted-foreground">{children}</p>;
}

/**
 * The settings that depend on what a component is.
 */
function TypeSettings({
	context,
	path,
	value
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly value: Template;
}) {
	const { template, onChange } = context;
	const set = (key: string, next: unknown) =>
		onChange(setAt(template, [...path, key], next) as Template);

	switch (value.type) {
		case 1: {
			const children = Array.isArray(value.components) ? value.components : [];
			const first = unwrap(children[0]);

			if (isObject(first) && SELECT_TYPES.includes(Number(first.type)))
				return (
					<SelectSettings
						context={context}
						path={innerPath(template, [...path, "components", 0])}
					/>
				);

			return (
				<Hint>
					Click a Button in the Action Row to change it, or the plus at the end to
					add one. An Action Row fits five.
				</Hint>
			);
		}
		case 2:
			return <ButtonSettings context={context} path={path} />;
		case 3:
		case 5:
		case 6:
		case 7:
		case 8:
			return <SelectSettings context={context} path={path} />;
		case 9: {
			const accessory = unwrap(value.accessory);
			const isButton = isObject(accessory) && accessory.type === 2;

			return (
				<Section title="Accessory">
					<Segments
						label="Accessory"
						value={isButton ? "button" : "picture"}
						options={[
							["picture", "Thumbnail"],
							["button", "Button"]
						]}
						onChange={next =>
							set(
								"accessory",
								next === "button"
									? createComponent(2, template)
									: { type: 11, media: { url: "" } }
							)
						}
					/>
					<Reveal isOpen={isButton} gap={12}>
						{isButton ? (
							<div className="flex flex-col gap-3">
								<ButtonSettings
									context={context}
									path={[...path, "accessory"]}
									gap={12}
								/>
							</div>
						) : null}
					</Reveal>
					<Reveal isOpen={!isButton} gap={12}>
						{isButton ? null : (
							<div className="flex flex-col gap-3">
								<MediaSettings
									context={context}
									path={[...path, "accessory"]}
								/>
							</div>
						)}
					</Reveal>
				</Section>
			);
		}
		case 10:
			return (
				<Hint>
					Type the text right on the message. Discord formatting works: **bold**,
					*italic*, # headings, -# small text, and [links](https://example.com).
				</Hint>
			);
		case 11:
			return <MediaSettings context={context} path={path} />;
		case 12:
			return <GallerySettings context={context} path={path} />;
		case 13: {
			const current = getAt(value, ["file", "url"]);
			const names = [
				...new Set(
					[
						...context.files,
						typeof current === "string"
							? current.replace("attachment://", "")
							: ""
					].filter(Boolean)
				)
			];

			return (
				<Section title="File">
					{names.length ? (
						<Select
							label="Which file"
							className="w-full"
							value={typeof current === "string" ? current : ""}
							options={names.map(name => ({
								value: `attachment://${name}`,
								label: name
							}))}
							onChange={next =>
								onChange(
									setAt(
										template,
										[...path, "file", "url"],
										next
									) as Template
								)
							}
						/>
					) : null}
					<Hint>Only files Repaint sends with this message can be shown.</Hint>
					<Toggle
						label="Spoiler"
						checked={value.spoiler === true}
						onChange={checked => set("spoiler", checked || undefined)}
					/>
				</Section>
			);
		}
		case 14:
			return (
				<Section title="Separator">
					<Toggle
						label="Divider line"
						checked={value.divider !== false}
						onChange={checked => set("divider", checked)}
					/>
					<Segments
						label="Spacing"
						value={value.spacing === 2 ? 2 : 1}
						options={[
							[1, "Small spacing"],
							[2, "Large spacing"]
						]}
						onChange={next => set("spacing", next)}
					/>
				</Section>
			);
		case 17:
			return (
				<Section title="Container">
					<ColourField
						label="Accent colour"
						value={value.accent_color}
						onChange={next => set("accent_color", next ?? undefined)}
					/>
					<Toggle
						label="Spoiler"
						checked={value.spoiler === true}
						onChange={checked => set("spoiler", checked || undefined)}
					/>
					<Hint>Add components inside the Container with its Add button.</Hint>
				</Section>
			);
		default:
			return <Hint>This component has no settings here. Change it in Raw.</Hint>;
	}
}

const SWATCHES = [
	[0x5865f2, "Blurple"],
	[0x57f287, "Green"],
	[0xfee75c, "Yellow"],
	[0xeb459e, "Fuchsia"],
	[0xed4245, "Red"],
	[0xe67e22, "Orange"],
	[0x99aab5, "Grey"],
	[0xffffff, "White"]
] as const;

/**
 * A colour picked from swatches or typed as a hex code.
 */
export function ColourField({
	label,
	value,
	onChange
}: {
	readonly label: string;
	readonly value: unknown;
	readonly onChange: (value: number | null) => void;
}) {
	const hex = colorToHex(value);

	return (
		<div className="grid gap-2">
			<span className="text-[14.5px] font-medium">{label}</span>
			<div role="group" aria-label={label} className="flex flex-wrap items-center gap-2">
				<button
					type="button"
					aria-label="No colour"
					title="No colour"
					aria-pressed={hex === null}
					className="size-8 rounded-full bg-[linear-gradient(135deg,transparent_45%,#f23f43_45%,#f23f43_55%,transparent_55%)] ring-1 ring-white/20 transition-shadow aria-pressed:ring-2 aria-pressed:ring-foreground"
					onClick={() => onChange(null)}
				/>
				{SWATCHES.map(([color, name]) => (
					<button
						key={color}
						type="button"
						aria-label={name}
						title={name}
						aria-pressed={value === color}
						className="size-8 rounded-full ring-offset-2 ring-offset-background transition-shadow aria-pressed:ring-2 aria-pressed:ring-foreground"
						style={{ background: colorToHex(color) ?? undefined }}
						onClick={() => onChange(color)}
					/>
				))}
				<input
					type="text"
					aria-label={`${label} hex code`}
					defaultValue={hex ?? ""}
					key={hex ?? "none"}
					placeholder="#5865f2"
					maxLength={7}
					className={cn(TEXT_INPUT, "w-28 font-mono")}
					onBlur={event => {
						const next = hexToColor(event.target.value.trim());

						if (next !== null || !event.target.value.trim()) onChange(next);
					}}
				/>
			</div>
		</div>
	);
}

/** A picture: its link, its description for screen readers, and whether it's a spoiler. */
function MediaSettings({
	context,
	path
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
}) {
	const spoiler = getAt(context.template, [...path, "spoiler"]);

	return (
		<>
			<PopoverText
				context={context}
				path={[...path, "media", "url"]}
				label="Media link"
				placeholder="https://… or a variable"
			/>
			<PopoverText context={context} path={[...path, "description"]} label="Description" />
			<Toggle
				label="Spoiler"
				checked={spoiler === true}
				onChange={checked =>
					context.onChange(
						setAt(
							context.template,
							[...path, "spoiler"],
							checked || undefined
						) as Template
					)
				}
			/>
		</>
	);
}

function GallerySettings({
	context,
	path
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
}) {
	const { template, onChange } = context;
	const listPath = [...path, "items"];
	const items = getAt(template, listPath);

	if (!Array.isArray(items))
		return <Hint>These items are made by a repeat. Change them in Raw.</Hint>;

	return (
		<Section title="Media Gallery">
			<Hint>Up to ten images or videos, each an https link or a variable.</Hint>
			<AnimatedList
				items={items}
				className="gap-3"
				onRemoved={index =>
					onChange(setAt(template, [...listPath, index], undefined) as Template)
				}
			>
				{(index, remove) => (
					<div className="grid gap-3 rounded-[8px] bg-card p-4">
						<EntryHeader
							title={`Item ${index + 1}`}
							index={index}
							count={items.length}
							onMove={to => onChange(moveAt(template, listPath, index, to))}
							onRemove={items.length > 1 ? remove : undefined}
						/>
						<LogicEntry
							context={context}
							path={[...listPath, index]}
							noun="this item"
						>
							{inner => <MediaSettings context={context} path={inner} />}
						</LogicEntry>
					</div>
				)}
			</AnimatedList>
			<button
				type="button"
				disabled={items.length >= 10}
				className="inline-flex h-10 w-fit items-center gap-2 rounded-[5px] bg-secondary px-3.5 text-[15px] transition-colors hover:bg-control-hover disabled:opacity-40"
				onClick={() =>
					onChange(
						setAt(template, listPath, [
							...items,
							{ media: { url: "" } }
						]) as Template
					)
				}
			>
				<Plus aria-hidden="true" className="size-4" />
				Add item
				<span className="text-muted-foreground tabular-nums">{items.length} of 10</span>
			</button>
		</Section>
	);
}

/** A card's title with move and remove buttons, for images and options. */
function EntryHeader({
	title,
	index,
	count,
	onMove,
	onRemove
}: {
	readonly title: string;
	readonly index: number;
	readonly count: number;
	readonly onMove: (to: number) => void;
	readonly onRemove?: () => void;
}) {
	const tool =
		"grid size-8 place-items-center rounded-[5px] text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-35";

	return (
		<div className="flex items-center gap-1">
			<span className="mr-auto text-[15px] font-semibold">{title}</span>
			<button
				type="button"
				aria-label={`Move ${title} up`}
				disabled={index === 0}
				className={tool}
				onClick={() => onMove(index - 1)}
			>
				<ArrowUp aria-hidden="true" className="size-4" />
			</button>
			<button
				type="button"
				aria-label={`Move ${title} down`}
				disabled={index === count - 1}
				className={tool}
				onClick={() => onMove(index + 1)}
			>
				<ArrowDown aria-hidden="true" className="size-4" />
			</button>
			{onRemove ? (
				<button
					type="button"
					aria-label={`Remove ${title}`}
					className={cn(tool, "hover:text-destructive")}
					onClick={onRemove}
				>
					<Trash2 aria-hidden="true" className="size-4" />
				</button>
			) : null}
		</div>
	);
}

/**
 * The variables that can name what an action works on, best match first.
 */
export function actionTargets(variables: ResponseVariableDefinitions, target: string): string[] {
	const names = Object.keys(variables).filter(name => variables[name]!.type !== "collection");
	const exact: Record<string, string> = {
		message_report: "message_report_id",
		ban_request: "ban_request_id",
		detection_case: "detection_case_id"
	};

	if (exact[target]) return names.filter(name => name === exact[target]);

	// A user is any ID that comes with a username, such as target_id with target_username.
	return names
		.filter(name => name.endsWith("_id") && names.includes(`${name.slice(0, -3)}_username`))
		.sort((left, right) => Number(right === "target_id") - Number(left === "target_id"));
}

const TARGET_LABELS: Record<string, string> = {
	user: "Which user",
	message_report: "Which report",
	ban_request: "Which ban request",
	detection_case: "Which case"
};

/**
 * What a button or option does when used: nothing built in, or one of Repaint's actions, with
 * what it works on.
 */
function ActionSettings({
	context,
	path,
	placement
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly placement: ResponseActionPlacement;
}) {
	const { template, onChange } = context;
	const value = getAt(template, path);
	const current = isObject(value) && typeof value.$action === "string" ? value.$action : "";
	const action = getResponseAction(current);
	const variables = scopeAt(context, path);
	const suggestions = action?.target ? actionTargets(variables, action.target) : [];
	const target = isObject(value) && typeof value.$target === "string" ? value.$target : "";

	return (
		<div className="grid gap-3">
			<label className="grid gap-1.5">
				<span className="text-[14.5px] font-medium">
					{placement === "button" ? "When clicked" : "When picked"}
				</span>
				<Select
					label={placement === "button" ? "When clicked" : "When picked"}
					className="w-full"
					value={current}
					options={[
						{ value: "", label: "Nothing built in" },
						...RESPONSE_ACTIONS.filter(entry =>
							// Widened, since some actions can only be buttons.
							(entry.placements as readonly string[]).includes(placement)
						).map(entry => ({
							value: entry.id,
							label: `${entry.group}: ${entry.label}`
						}))
					]}
					onChange={next => {
						let updated = setAt(
							template,
							[...path, "$action"],
							next || undefined
						);
						const nextAction = getResponseAction(next);

						if (!nextAction?.target)
							updated = setAt(updated, [...path, "$target"], undefined);
						// Repaint makes the ID for a button that runs an action.
						if (next && placement === "button")
							updated = setAt(updated, [...path, "custom_id"], undefined);
						if (
							!next &&
							placement === "button" &&
							!getAt(updated, [...path, "custom_id"])
						)
							updated = setAt(
								updated,
								[...path, "custom_id"],
								createComponent(2, template).custom_id
							);
						onChange(updated as Template);
					}}
				/>
			</label>
			{action ? (
				<Hint>
					{action.description} Repaint checks the clicker's permissions first.
				</Hint>
			) : null}
			{action?.target ? (
				<div className="grid gap-1.5">
					<span className="text-[14.5px] font-medium">
						{TARGET_LABELS[action.target]}
					</span>
					<IdField
						label={TARGET_LABELS[action.target]!}
						value={target}
						kinds={[]}
						variables={variables}
						placeholder={
							suggestions[0]
								? `\${${suggestions[0]}}`
								: action.targetDefaultsToClicker
									? "Whoever clicked"
									: "An ID or a variable"
						}
						onChange={next =>
							onChange(
								setAt(
									template,
									[...path, "$target"],
									next || undefined
								) as Template
							)
						}
					/>
					{suggestions.length ? (
						<div className="flex flex-wrap items-center gap-1.5">
							<span className="text-[14px] text-muted-foreground">
								From this message:
							</span>
							{suggestions.slice(0, 4).map(name => (
								<button
									key={name}
									type="button"
									aria-pressed={target === `\${${name}}`}
									className="rounded-[4px] bg-secondary px-2 py-1 font-mono text-[13px] text-lilac transition-colors hover:bg-control-hover aria-pressed:bg-primary/20"
									onClick={() =>
										onChange(
											setAt(
												template,
												[...path, "$target"],
												`\${${name}}`
											) as Template
										)
									}
								>
									{name}
								</button>
							))}
						</div>
					) : (
						<Hint>
							{action.targetDefaultsToClicker
								? "Leave it empty to use whoever clicked, or enter an ID or a variable."
								: "This message has no matching variable, so enter an ID or a variable from your command."}
						</Hint>
					)}
				</div>
			) : null}
		</div>
	);
}

/**
 * An ID: typing a name suggests the server's channels or roles, and typing $ suggests variables
 * that hold an ID.
 */
function IdField({
	label,
	value,
	kinds,
	variables,
	placeholder,
	onChange
}: {
	readonly label: string;
	readonly value: string;
	readonly kinds: readonly ("channel" | "role" | "user")[];
	readonly variables: ResponseVariableDefinitions;
	readonly placeholder?: string;
	readonly onChange: (value: string) => void;
}) {
	const { workspace } = useDraft();
	const input = useRef<HTMLInputElement>(null);
	const suggest = useSuggest({
		input,
		value,
		source: {
			mode: "id",
			variables,
			channels: workspace.channels,
			roles: workspace.roles,
			idKinds: kinds
		},
		onChange
	});

	return (
		<div className="relative">
			<input
				ref={input}
				type="text"
				aria-label={label}
				value={value}
				placeholder={placeholder}
				autoComplete="off"
				spellCheck={false}
				className={cn(TEXT_INPUT, "font-mono text-[14.5px]")}
				{...suggest.fieldProps}
				onChange={event => onChange(event.target.value)}
			/>
			{suggest.list}
		</div>
	);
}

const BUTTON_COLOURS = [
	[1, "Primary"],
	[2, "Secondary"],
	[3, "Success"],
	[4, "Danger"],
	[5, "Link"]
] as const;

function ButtonSettings({
	context,
	path,
	gap = 24
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	/** The gap between sections where it's shown, so folded sections leave none. */
	readonly gap?: number;
}) {
	const { template, onChange } = context;
	const value = getAt(template, path) as Template;
	const style = Number(value.style) || 1;

	if (style === 6)
		return (
			<Section title="Premium">
				<Hint>A Premium button sells a product, chosen by its SKU ID.</Hint>
				<PopoverText context={context} path={[...path, "sku_id"]} label="SKU ID" />
			</Section>
		);

	return (
		<>
			<Section title="Style">
				<div role="radiogroup" aria-label="Style" className="flex flex-wrap gap-2">
					{BUTTON_COLOURS.map(([option, name]) => (
						<button
							key={option}
							type="button"
							role="radio"
							aria-checked={style === option}
							className={cn(
								"inline-flex h-9 items-center gap-1.5 rounded-[8px] px-4 text-[14.5px] font-medium ring-offset-2 ring-offset-background transition-shadow aria-checked:ring-2 aria-checked:ring-foreground",
								BUTTON_STYLES[option]
							)}
							onClick={() => {
								let next = setAt(template, [...path, "style"], option);

								if (option === 5) {
									next = setAt(next, [...path, "custom_id"], undefined);
									next = setAt(next, [...path, "$action"], undefined);
									next = setAt(next, [...path, "$target"], undefined);
									if (typeof value.url !== "string")
										next = setAt(next, [...path, "url"], "https://");
								} else if (style === 5) {
									next = setAt(next, [...path, "url"], undefined);
									next = setAt(
										next,
										[...path, "custom_id"],
										createComponent(2, template).custom_id
									);
								}
								onChange(next as Template);
							}}
						>
							{name}
							{option === 5 ? (
								<ExternalLink aria-hidden="true" className="size-3.5" />
							) : null}
						</button>
					))}
				</div>
				<PopoverText
					context={context}
					path={[...path, "label"]}
					label="Label"
					placeholder="Up to 80 characters"
				/>
				<label className="grid gap-1.5">
					<span className="text-[14.5px] font-medium">Emoji</span>
					<input
						type="text"
						defaultValue={emojiText(value.emoji)}
						key={emojiText(value.emoji)}
						placeholder="Paste an emoji, or <:name:123456789012345678>"
						className={TEXT_INPUT}
						onBlur={event =>
							onChange(
								setAt(
									template,
									[...path, "emoji"],
									parseEmoji(event.target.value)
								) as Template
							)
						}
					/>
				</label>
				<Toggle
					label="Disabled"
					description="Shown, but nobody can click it."
					checked={value.disabled === true}
					onChange={checked =>
						onChange(
							setAt(
								template,
								[...path, "disabled"],
								checked || undefined
							) as Template
						)
					}
				/>
			</Section>
			<Reveal isOpen={style === 5} gap={gap}>
				{style === 5 ? (
					<Section title="Link">
						<PopoverText
							context={context}
							path={[...path, "url"]}
							label="Opens this link"
							placeholder="https://…"
						/>
						<Hint>
							Link buttons open a website. They can't run actions or custom
							command steps.
						</Hint>
					</Section>
				) : null}
			</Reveal>
			<Reveal isOpen={style !== 5} gap={gap}>
				{style === 5 ? null : (
					<Section title="What it does">
						<ActionSettings context={context} path={path} placement="button" />
						<Reveal isOpen={typeof value.$action !== "string"} gap={12}>
							{typeof value.$action === "string" ? null : (
								<Disclosure title="Advanced">
									<div className="grid gap-2">
										<PopoverText
											context={context}
											path={[...path, "custom_id"]}
											label="Custom ID"
										/>
										<Hint>
											Custom commands use this to tell which button
											was clicked. Repaint makes one for you, so
											change it only to match a command.
										</Hint>
									</div>
								</Disclosure>
							)}
						</Reveal>
					</Section>
				)}
			</Reveal>
		</>
	);
}

const CHANNEL_KINDS = [
	[0, "Text"],
	[2, "Voice"],
	[4, "Category"],
	[5, "Announcement"],
	[15, "Forum"],
	[16, "Media"],
	[13, "Stage"],
	[11, "Public thread"],
	[12, "Private thread"],
	[10, "Announcement thread"]
] as const;

/**
 * What's wrong with a dropdown's picks and options, in words, or nothing.
 */
export function selectProblem(value: Template): string {
	const min = value.min_values ?? 1;
	const max = value.max_values ?? 1;

	if (
		!Number.isInteger(min) ||
		!Number.isInteger(max) ||
		Number(min) < 0 ||
		Number(max) < 1 ||
		Number(max) > 25 ||
		Number(min) > Number(max)
	)
		return "Picks must be whole numbers: at least 0 to 25, at most 1 to 25, and the least no more than the most.";
	if (value.type !== 3) return "";

	let source = value.options;

	while (logicKind(source) === "condition") source = (source as Template).$then;

	const isLoop = logicKind(source) === "loop";
	const rows = isLoop ? [(source as Template).$template] : source;

	if (isLoop && !/^[A-Za-z_]\w*$/.test(String((source as Template).$as)))
		return "Give each item a name of letters, numbers, and underscores.";
	if (!Array.isArray(rows) || !rows.length || rows.length > 25)
		return "Add between 1 and 25 options.";

	const values = new Set<unknown>();

	for (const [index, raw] of rows.entries()) {
		const option = unwrap(raw);

		if (!isObject(option)) continue;

		// An option that runs an action gets its value from Repaint.
		for (const key of typeof option.$action === "string" ? ["label"] : ["label", "value"]) {
			const text = option[key];

			if (
				typeof text === "string"
					? !text.trim() || text.length > 100
					: text === undefined
			)
				return `Option ${index + 1} needs a ${key} of 1 to 100 characters.`;
		}
		if (typeof option.description === "string" && option.description.length > 100)
			return `Option ${index + 1}'s description can be 100 characters at most.`;
		if (typeof option.value === "string" && values.has(option.value))
			return "Each option needs its own value.";
		values.add(option.value);
	}

	if (!isLoop && Number(max) > rows.length)
		return "People can't pick more options than there are.";
	if (
		!isLoop &&
		rows.filter(raw => isObject(unwrap(raw)) && (unwrap(raw) as Template).default === true)
			.length > Number(max)
	)
		return "More options start picked than people can pick.";

	return "";
}

function SelectSettings({
	context,
	path
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
}) {
	const { template, onChange } = context;
	const value = getAt(template, path) as Template;
	const type = Number(value.type);
	const max = Number(value.max_values ?? 1);
	const isSeveral = max > 1;
	const problem = selectProblem(value);
	const showsProblems = useContext(ShowsProblems);
	const set = (key: string, next: unknown) =>
		onChange(setAt(template, [...path, key], next) as Template);
	const channelTypes = Array.isArray(value.channel_types)
		? (value.channel_types as number[])
		: [];

	return (
		<>
			<Section title="Picks">
				<label className="grid gap-1.5">
					<span className="text-[14.5px] font-medium">Type</span>
					<Select
						label="Type"
						className="w-full"
						value={String(type)}
						options={[
							{ value: "3", label: "String Select: options you write" },
							{ value: "5", label: "User Select: members" },
							{ value: "6", label: "Role Select: roles" },
							{ value: "7", label: "Mentionable Select: members and roles" },
							{ value: "8", label: "Channel Select: channels" }
						]}
						onChange={next => {
							const {
								options: _options,
								channel_types: _channels,
								default_values: _defaults,
								...rest
							} = value;
							const updated: Template = { ...rest, type: Number(next) };

							if (next === "3")
								updated.options = [
									{ label: "Option 1", value: "option-1" }
								];
							onChange(setAt(template, path, updated) as Template);
						}}
					/>
				</label>
				<PopoverText
					context={context}
					path={[...path, "placeholder"]}
					label="Placeholder"
					placeholder="Shown before anyone picks"
				/>
				<Segments
					label="How many they can pick"
					value={isSeveral ? "several" : "one"}
					options={[
						["one", "One"],
						["several", "Several"]
					]}
					onChange={next =>
						onChange(
							setAt(
								setAt(
									template,
									[...path, "min_values"],
									next === "one" ? undefined : 1
								),
								[...path, "max_values"],
								next === "one"
									? undefined
									: Math.min(
											type === 3 && Array.isArray(value.options)
												? value.options.length || 2
												: 25,
											25
										)
							) as Template
						)
					}
				/>
				<Reveal isOpen={isSeveral} gap={12}>
					{isSeveral ? (
						<div className="flex flex-wrap gap-4">
							{(
								[
									["min_values", "At least"],
									["max_values", "At most"]
								] as const
							).map(([key, label]) => (
								<label
									key={key}
									className="flex items-center gap-2.5 text-[15px]"
								>
									{label}
									<input
										type="number"
										min={key === "min_values" ? 0 : 1}
										max={25}
										value={Number(value[key] ?? 1)}
										className={NUMBER_INPUT}
										onChange={event =>
											set(key, Number(event.target.value))
										}
									/>
								</label>
							))}
						</div>
					) : null}
				</Reveal>
				<Reveal isOpen={type === 8} gap={12}>
					{type === 8 ? (
						<div className="grid gap-2">
							<span className="text-[14.5px] font-medium">Channel types</span>
							<div className="flex flex-wrap gap-1.5">
								{CHANNEL_KINDS.map(([id, name]) => (
									<button
										key={id}
										type="button"
										aria-pressed={channelTypes.includes(id)}
										className="h-8 rounded-[5px] bg-secondary px-3 text-[14px] transition-colors hover:bg-control-hover aria-pressed:bg-primary/20 aria-pressed:text-mist"
										onClick={() => {
											const next = channelTypes.includes(id)
												? channelTypes.filter(
														entry => entry !== id
													)
												: [...channelTypes, id];

											set(
												"channel_types",
												next.length ? next : undefined
											);
										}}
									>
										{name}
									</button>
								))}
							</div>
							<Hint>Leave every type off to allow all of them.</Hint>
						</div>
					) : null}
				</Reveal>
				<Toggle
					label="Disabled"
					description="Shown, but nobody can pick from it."
					checked={value.disabled === true}
					onChange={checked => set("disabled", checked || undefined)}
				/>
			</Section>
			<Reveal isOpen={type === 3} gap={24}>
				{type === 3 ? (
					<OptionsEditor context={context} path={[...path, "options"]} />
				) : null}
			</Reveal>
			<Disclosure title="Advanced">
				<div className="grid gap-4">
					<PopoverText
						context={context}
						path={[...path, "custom_id"]}
						label="Custom ID"
					/>
					<Hint>
						Custom commands use this to tell which select was used. Repaint makes
						one for you.
					</Hint>
					{type !== 3 ? (
						<DefaultValues
							context={context}
							path={[...path, "default_values"]}
							type={type}
						/>
					) : null}
				</div>
			</Disclosure>
			<Reveal isOpen={showsProblems && Boolean(problem)} gap={24}>
				{showsProblems && problem ? <Issue>{problem}</Issue> : null}
			</Reveal>
		</>
	);
}

/**
 * An option's card with a picker for its "Otherwise" version, when it has one.
 */
function OptionVersions({
	context,
	path,
	children
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly children: (path: TemplatePath) => ReactNode;
}) {
	const version = useVersion(context.template, path, 12);

	return (
		<>
			{version.picker}
			{children(version.path)}
		</>
	);
}

/** The select a component is or holds in its Action Row, for checking it before closing. */
function selectIn(template: unknown, path: TemplatePath): Template | null {
	const value = getAt(template, path);

	if (!isObject(value)) return null;
	if (SELECT_TYPES.includes(Number(value.type))) return value;
	if (value.type !== 1 || !Array.isArray(value.components)) return null;

	const first = getAt(template, innerPath(template, [...path, "components", 0]));

	return isObject(first) && SELECT_TYPES.includes(Number(first.type)) ? first : null;
}

/**
 * What a member, role, or channel dropdown has picked when it's sent.
 */
function DefaultValues({
	context,
	path,
	type
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly type: number;
}) {
	const { template, onChange } = context;
	const list = getAt(template, path);
	const kinds = ({ 5: ["user"], 6: ["role"], 7: ["user", "role"], 8: ["channel"] } as const)[
		type as 5 | 6 | 7 | 8
	] ?? ["user"];

	if (list !== undefined && !Array.isArray(list))
		return <Hint>These are chosen by a condition or repeat. Change them in Raw.</Hint>;

	const entries = list ?? [];

	return (
		<div className="grid gap-3">
			<span className="text-[14.5px] font-medium">Default values</span>
			{entries.map((entry, index) => (
				<div key={index} className="flex items-center gap-2">
					<div className="min-w-0 flex-1">
						<IdField
							label={`Picked ${index + 1}`}
							value={String(getAt(entry, ["id"]) ?? "")}
							kinds={kinds}
							variables={scopeAt(context, path)}
							placeholder="An ID, a name, or $ for a variable"
							onChange={next =>
								onChange(
									setAt(
										template,
										[...path, index, "id"],
										next
									) as Template
								)
							}
						/>
					</div>
					{kinds.length > 1 ? (
						<Select
							label="Kind"
							className="min-w-28"
							value={String(getAt(entry, ["type"]) ?? "user")}
							options={kinds.map(kind => ({
								value: kind,
								label: kind === "user" ? "Member" : "Role"
							}))}
							onChange={next =>
								onChange(
									setAt(
										template,
										[...path, index, "type"],
										next
									) as Template
								)
							}
						/>
					) : null}
					<button
						type="button"
						aria-label={`Remove picked ${index + 1}`}
						className="grid size-10 shrink-0 place-items-center rounded-[5px] text-muted-foreground transition-colors hover:bg-control-hover hover:text-destructive"
						onClick={() =>
							onChange(
								setAt(
									template,
									path,
									entries.length > 1
										? entries.filter(
												(_, position) => position !== index
											)
										: undefined
								) as Template
							)
						}
					>
						<Trash2 aria-hidden="true" className="size-4" />
					</button>
				</div>
			))}
			<button
				type="button"
				disabled={entries.length >= 25}
				className="inline-flex h-10 w-fit items-center gap-2 rounded-[5px] bg-secondary px-3.5 text-[15px] transition-colors hover:bg-control-hover disabled:opacity-40"
				onClick={() =>
					onChange(
						setAt(template, path, [
							...entries,
							{ id: "", type: kinds[0] }
						]) as Template
					)
				}
			>
				<Plus aria-hidden="true" className="size-4" />
				Add a default value
			</button>
		</div>
	);
}

/**
 * A dropdown's options: written one by one, or one for each item in a list.
 */
function OptionsEditor({
	context,
	path
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
}) {
	const { template, onChange } = context;
	const source = getAt(template, path);
	const isLoop = logicKind(source) === "loop";
	const variables = scopeAt(context, path);
	const collections = Object.keys(variables).filter(
		name => variables[name]!.type === "collection"
	);

	const card = (optionPath: TemplatePath, name: string) => {
		const option = getAt(template, optionPath);
		const value = isObject(option) ? option : {};
		const label = typeof value.label === "string" ? value.label : "";

		return (
			<div className="grid gap-3">
				<div className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-2">
					<input
						type="text"
						aria-label={`${name} emoji`}
						title="Paste an emoji, or a server emoji like <:name:123>"
						defaultValue={emojiText(value.emoji)}
						key={emojiText(value.emoji)}
						placeholder="Emoji"
						className={cn(TEXT_INPUT, "text-center")}
						onBlur={event =>
							onChange(
								setAt(
									template,
									[...optionPath, "emoji"],
									parseEmoji(event.target.value)
								) as Template
							)
						}
					/>
					<input
						type="text"
						aria-label={`${name} label`}
						value={label}
						maxLength={100}
						placeholder={isLoop ? "Label, such as ${item.name}" : "Label"}
						className={TEXT_INPUT}
						onChange={event => {
							const next = event.target.value;
							let updated = setAt(template, [...optionPath, "label"], next);

							// The value follows the label until someone changes it.
							if (
								!isLoop &&
								(value.value === undefined || value.value === slug(label))
							)
								updated = setAt(
									updated,
									[...optionPath, "value"],
									slug(next)
								);
							onChange(
								updated as Template,
								JSON.stringify([...optionPath, "label"])
							);
						}}
					/>
				</div>
				<PopoverText
					context={context}
					path={[...optionPath, "description"]}
					label="Description"
					placeholder="Optional, under the label"
				/>
				<Toggle
					label="Default"
					checked={value.default === true}
					onChange={checked =>
						onChange(
							setAt(
								template,
								[...optionPath, "default"],
								checked || undefined
							) as Template
						)
					}
				/>
				<Disclosure title="Value and action">
					<div className="grid gap-4">
						{typeof value.$action === "string" ? null : (
							<PopoverText
								context={context}
								path={[...optionPath, "value"]}
								label="Value"
								placeholder={isLoop ? "Such as ${item.id}" : undefined}
							/>
						)}
						<ActionSettings
							context={context}
							path={optionPath}
							placement="option"
						/>
					</div>
				</Disclosure>
			</div>
		);
	};

	return (
		<Section title="Options">
			{collections.length || isLoop ? (
				<Segments
					label="Where options come from"
					value={isLoop ? "loop" : "fixed"}
					options={[
						["fixed", "Written here"],
						["loop", "One per list item"]
					]}
					onChange={next => {
						if (next === "fixed") {
							onChange(
								setAt(template, path, [
									structuredClone((source as Template).$template)
								]) as Template
							);

							return;
						}

						const collection = collections[0]!;
						const definition = variables[collection];
						const items =
							definition && "items" in definition
								? Object.keys(definition.items ?? {})
								: [];
						const shown =
							items.find(key => ["name", "label", "title"].includes(key)) ??
							items[0] ??
							"value";
						const id = items.find(key => key === "id") ?? shown;

						onChange(
							setAt(template, path, {
								$each: collection,
								$as: "item",
								$template: {
									label: `\${item.${shown}}`,
									value: `\${item.${id}}`
								}
							}) as Template
						);
					}}
				/>
			) : null}
			{isLoop ? (
				<div className="grid gap-4 rounded-[8px] bg-card p-4">
					<LogicControls
						context={context}
						path={path}
						noun="each option"
						isDetailsOnly
					/>
					<span className="text-[15px] font-semibold">Each option</span>
					{card([...path, "$template"], "Each option")}
				</div>
			) : Array.isArray(source) ? (
				<>
					<AnimatedList
						items={source}
						className="gap-3"
						onRemoved={index =>
							onChange(
								setAt(template, [...path, index], undefined) as Template
							)
						}
					>
						{(index, remove) => (
							<div className="flex flex-col gap-3 rounded-[8px] bg-card p-4">
								<EntryHeader
									title={`Option ${index + 1}`}
									index={index}
									count={source.length}
									onMove={to =>
										onChange(moveAt(template, path, index, to))
									}
									onRemove={source.length > 1 ? remove : undefined}
								/>
								<OptionVersions context={context} path={[...path, index]}>
									{inner => card(inner, `Option ${index + 1}`)}
								</OptionVersions>
								{
									<Disclosure
										title="When it shows"
										defaultOpen={
											logicKind(source[index]) === "condition"
										}
									>
										<div className="grid">
											<LogicControls
												context={context}
												path={[...path, index]}
												noun="this option"
											/>
										</div>
									</Disclosure>
								}
							</div>
						)}
					</AnimatedList>
					<button
						type="button"
						disabled={source.length >= 25}
						className="inline-flex h-10 w-fit items-center gap-2 rounded-[5px] bg-secondary px-3.5 text-[15px] transition-colors hover:bg-control-hover disabled:opacity-40"
						onClick={() =>
							onChange(
								setAt(template, path, [
									...source,
									{
										label: `Option ${source.length + 1}`,
										value: `option-${source.length + 1}`
									}
								]) as Template
							)
						}
					>
						<Plus aria-hidden="true" className="size-4" />
						Add option
						<span className="text-muted-foreground tabular-nums">
							{source.length} of 25
						</span>
					</button>
				</>
			) : (
				<Hint>These options change with a condition. Change them in Raw.</Hint>
			)}
		</Section>
	);
}

/** Whether a message uses the advanced layout, for the canvas and footer. */
export { isBlocks };
