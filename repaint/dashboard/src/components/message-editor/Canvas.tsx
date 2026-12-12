import {
	ArrowDown,
	ArrowUp,
	CalendarClock,
	Image,
	ImagePlus,
	Plus,
	Repeat,
	SlidersHorizontal,
	Trash2,
	X
} from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/Popover";
import { Switch } from "@/components/ui/Switch";
import { cn } from "@/lib/Utils";

import { countComponents, isBlocks } from "./Blocks";
import { AddPartMenu, ColourField, ComponentList } from "./Components";
import { DISCORD, DiscordFrame } from "./DiscordMessage";
import {
	AnimatedList,
	CanvasText,
	LogicControls,
	LogicEntry,
	PartSettings,
	isLogicProblem,
	PopoverText,
	RawNote,
	type CanvasContext
} from "./Parts";
import {
	Limits,
	countEmbedText,
	getAt,
	isObject,
	isWithin,
	logicKind,
	moveAt,
	setAt,
	type Template,
	type TemplatePath
} from "./Template";

export type { CanvasContext } from "./Parts";

/**
 * The visual editor: the message drawn as Discord shows it, with every part editable in place.
 */
export function Canvas({
	isText = false,
	...context
}: CanvasContext & { readonly isText?: boolean }) {
	if (isText) return <TextCanvas context={context} />;

	const { template } = context;
	const blocks = isBlocks(template);
	const embeds = template.embeds;
	const parts = countComponents(template.components);
	const embedText = countEmbedText(template);
	const isEmpty = blocks && !(Array.isArray(template.components) && template.components.length);

	return (
		<DiscordFrame className="min-h-[280px]">
			{blocks ? null : (
				<CanvasText
					context={context}
					path={["content"]}
					label="Message text"
					placeholder="Write a message…"
					limit={Limits.content}
					multiline
					className="text-[15.5px]"
				/>
			)}
			{blocks ? null : <EmbedList context={context} embeds={embeds} />}
			<div className={cn(!blocks && "pt-1")}>
				<ComponentList context={context} listPath={["components"]} />
			</div>
			{isEmpty ? (
				<p className={cn("py-6 text-center text-[15px]", DISCORD.muted)}>
					Stack Text Displays, Media Galleries, Containers, and Action Rows in any
					order. Start with Add.
				</p>
			) : null}
			<div className="mt-2 flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-3">
				<AddPartMenu context={context} listPath={["components"]} />
				{blocks ? (
					<Counter
						value={parts}
						limit={40}
						label="components"
						title="Discord allows 40 components in a message, counting everything inside Containers, Sections, and Action Rows."
					/>
				) : Array.isArray(embeds) && embeds.length ? (
					<Counter
						value={embedText}
						limit={Limits.embedTotal}
						label="embed characters"
						title="Discord allows 6,000 characters across all of a message's embeds."
					/>
				) : null}
				<MessageOptions context={context} />
			</div>
		</DiscordFrame>
	);
}

function Counter({
	value,
	limit,
	label,
	title
}: {
	readonly value: number;
	readonly limit: number;
	readonly label: string;
	readonly title: string;
}) {
	return (
		<span
			className={cn(
				"text-[13px] tabular-nums",
				value > limit ? "text-[#f23f43]" : DISCORD.muted
			)}
			title={title}
		>
			{value.toLocaleString("en")} / {limit.toLocaleString("en")} {label}
		</span>
	);
}

/**
 * A text response: lines of text, some of them repeated for each item in a list.
 */
function TextCanvas({ context }: { readonly context: CanvasContext }) {
	const { template, onChange } = context;
	const content = template.content;
	// A single text is edited as a list of one, which the file's text joins line by line.
	const lines = Array.isArray(content) ? content : content === undefined ? [] : [content];
	const collections = Object.entries(context.variables).filter(
		([, definition]) => definition.type === "collection"
	);
	const setLines = (next: unknown[]) => onChange(setAt(template, ["content"], next) as Template);
	const view = { ...context, template: { ...template, content: lines } };

	return (
		<div className="grid gap-3 rounded-[8px] bg-card p-4">
			<p className="text-[14.5px] text-muted-foreground">
				The file's text. Each entry starts on a new line.
			</p>
			{lines.length ? (
				<AnimatedList
					items={lines}
					className="gap-2"
					onRemoved={index =>
						setLines(lines.filter((_, position) => position !== index))
					}
				>
					{(index, remove) => (
						<div className="flex items-start gap-2 rounded-[6px] bg-background/50 p-2">
							<div className="min-w-0 flex-1">
								<LogicEntry
									context={view}
									path={["content", index]}
									noun="this text"
								>
									{path => (
										<CanvasText
											context={view}
											path={path}
											label={`Text ${index + 1}`}
											placeholder="Write something…"
											multiline
											className="font-mono text-[14.5px]"
										/>
									)}
								</LogicEntry>
							</div>
							<button
								type="button"
								aria-label={`Remove text ${index + 1}`}
								className="grid size-8 shrink-0 place-items-center rounded-[5px] text-muted-foreground transition-colors hover:bg-control-hover hover:text-destructive"
								onClick={remove}
							>
								<Trash2 aria-hidden="true" className="size-4" />
							</button>
						</div>
					)}
				</AnimatedList>
			) : (
				<p className="py-4 text-center text-[15px] text-muted-foreground">
					This file has no text yet.
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				<button
					type="button"
					className="inline-flex h-10 items-center gap-2 rounded-[5px] bg-secondary px-3.5 text-[15px] transition-colors hover:bg-control-hover"
					onClick={() => setLines([...lines, ""])}
				>
					<Plus aria-hidden="true" className="size-4" />
					Add text
				</button>
				{collections.length ? (
					<button
						type="button"
						className="inline-flex h-10 items-center gap-2 rounded-[5px] bg-secondary px-3.5 text-[15px] transition-colors hover:bg-control-hover"
						onClick={() => {
							const [name, definition] = collections[0]!;
							const property =
								Object.keys(
									"items" in definition ? (definition.items ?? {}) : {}
								)[0] ?? "value";

							setLines([
								...lines,
								{
									$each: name,
									$as: "item",
									$template: `\${item.${property}}`,
									$separator: "\n"
								}
							]);
						}}
					>
						<Repeat aria-hidden="true" className="size-4" />
						Add a line per list item
					</button>
				) : null}
			</div>
		</div>
	);
}

function EmbedList({
	context,
	embeds
}: {
	readonly context: CanvasContext;
	readonly embeds: unknown;
}) {
	if (embeds === undefined) return null;

	if (!Array.isArray(embeds))
		return (
			<div className="pt-2">
				<LogicEntry context={context} path={["embeds"]} noun="the embeds">
					{path =>
						isObject(getAt(context.template, path)) ? (
							<EmbedEditor
								context={context}
								path={path}
								name="Each embed"
								onRemove={() =>
									context.onChange(
										setAt(
											context.template,
											["embeds"],
											undefined
										) as Template
									)
								}
							/>
						) : (
							<RawNote onOpenRaw={context.onOpenRaw}>
								These embeds are written in Raw.
							</RawNote>
						)
					}
				</LogicEntry>
			</div>
		);

	return (
		<AnimatedList
			items={embeds}
			onRemoved={index =>
				context.onChange(
					setAt(context.template, ["embeds", index], undefined) as Template
				)
			}
		>
			{(index, remove) => (
				<div className="pt-2">
					<LogicEntry context={context} path={["embeds", index]} noun="this embed">
						{path =>
							isObject(getAt(context.template, path)) &&
							logicKind(getAt(context.template, path)) === "object" ? (
								<EmbedEditor
									context={context}
									path={path}
									entryPath={["embeds", index]}
									name={
										embeds.length > 1 ? `Embed ${index + 1}` : "Embed"
									}
									onRemove={remove}
								/>
							) : (
								<RawNote onOpenRaw={context.onOpenRaw}>
									Embed {index + 1} is written in Raw.
								</RawNote>
							)
						}
					</LogicEntry>
				</div>
			)}
		</AnimatedList>
	);
}

function EmbedEditor({
	context,
	path,
	entryPath,
	name,
	onRemove
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	/** The embed's place in the list, when it has one, for when it shows. */
	readonly entryPath?: TemplatePath;
	readonly name: string;
	readonly onRemove: () => void;
}) {
	const { template, onChange } = context;
	const embed = getAt(template, path) as Template;
	const fieldsPath = [...path, "fields"];
	const fields = embed.fields;
	const canAddField =
		fields === undefined || (Array.isArray(fields) && fields.length < Limits.fields);
	const timestamp = getAt(embed, ["timestamp"]);
	const color =
		typeof embed.color === "number" ? `#${embed.color.toString(16).padStart(6, "0")}` : null;

	return (
		<article
			aria-label={name}
			className={cn(
				"group/embed grid max-w-[560px] min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5 [overflow-wrap:anywhere] rounded-[4px] border-l-4 py-3 pr-2 pl-3",
				DISCORD.embed
			)}
			style={{ borderLeftColor: color ?? "#1e1f22" }}
		>
			{/* On phones the embed's controls move above its text, so the text gets the width. */}
			<div className="flex items-start gap-1 max-sm:flex-col-reverse max-sm:items-stretch">
				<div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1">
					<div className="flex items-center gap-1">
						<div className="min-w-0 flex-1">
							<CanvasText
								context={context}
								path={[...path, "author", "name"]}
								label={`${name} author`}
								placeholder="Author"
								limit={Limits.author}
								className="text-[14px] font-semibold text-white"
							/>
						</div>
						<PartSettings
							label={`${name} author settings`}
							title="Author"
							owns={problem => isWithin(problem, [...path, "author"])}
							description="The small line above the title."
						>
							<PopoverText
								context={context}
								path={[...path, "author", "icon_url"]}
								label="Icon link"
								placeholder="https://…"
							/>
							<PopoverText
								context={context}
								path={[...path, "author", "url"]}
								label="Link when clicked"
								placeholder="https://…"
							/>
						</PartSettings>
					</div>
					<CanvasText
						context={context}
						path={[...path, "title"]}
						label={`${name} title`}
						placeholder="Title"
						limit={Limits.title}
						className="text-[16px] font-semibold text-white"
					/>
					<CanvasText
						context={context}
						path={[...path, "description"]}
						label={`${name} description`}
						placeholder="Description"
						limit={Limits.description}
						multiline
						className="text-[14px]"
					/>
				</div>
				<div className="flex shrink-0 items-center max-sm:justify-end">
					<PartSettings
						label={`${name} thumbnail`}
						title="Thumbnail"
						owns={problem => isWithin(problem, [...path, "thumbnail"])}
						description="The small picture in the top right corner."
						icon={ImagePlus}
						isSet={isObject(embed.thumbnail)}
					>
						<PopoverText
							context={context}
							path={[...path, "thumbnail", "url"]}
							label="Picture link"
							placeholder="https://…"
						/>
					</PartSettings>
					<PartSettings
						label={`${name} settings`}
						title={name}
						description="The colour, the title's link, and when it shows."
						owns={problem =>
							isWithin(problem, [...path, "color"]) ||
							isWithin(problem, [...path, "url"]) ||
							(entryPath !== undefined && isLogicProblem(problem, entryPath))
						}
					>
						<ColourField
							label="Colour"
							value={embed.color}
							onChange={next =>
								onChange(
									setAt(
										template,
										[...path, "color"],
										next ?? undefined
									) as Template,
									"color"
								)
							}
						/>
						<PopoverText
							context={context}
							path={[...path, "url"]}
							label="Title link"
							placeholder="https://…"
						/>
						{entryPath ? (
							<div className="grid gap-2 border-t border-white/[0.06] pt-4">
								<span className="text-[14.5px] font-medium">
									When it shows
								</span>
								<LogicControls
									context={context}
									path={entryPath}
									noun="this embed"
								/>
							</div>
						) : null}
						<button
							type="button"
							className="inline-flex h-10 items-center justify-center gap-2 rounded-[5px] text-[15px] font-medium text-destructive transition-colors hover:bg-destructive/10"
							onClick={onRemove}
						>
							<Trash2 aria-hidden="true" className="size-4" />
							Remove embed
						</button>
					</PartSettings>
					<button
						type="button"
						aria-label={`Remove ${name.toLowerCase()}`}
						title="Remove embed"
						className="grid size-8 place-items-center rounded-[5px] text-[#949ba4] transition-colors hover:bg-white/[0.08] hover:text-white"
						onClick={onRemove}
					>
						<X aria-hidden="true" className="size-[18px]" />
					</button>
				</div>
			</div>

			<FieldList context={context} path={fieldsPath} />

			<div className="flex items-center gap-1">
				<PartSettings
					label={`${name} image`}
					title="Image"
					owns={problem => isWithin(problem, [...path, "image"])}
					description="The large picture under the text."
					icon={Image}
					isSet={isObject(embed.image)}
				>
					<PopoverText
						context={context}
						path={[...path, "image", "url"]}
						label="Picture link"
						placeholder="https://…"
					/>
				</PartSettings>
				<button
					type="button"
					disabled={!canAddField}
					className="inline-flex h-8 items-center gap-1.5 rounded-[5px] px-2 text-[13.5px] text-[#949ba4] transition-colors hover:bg-white/[0.06] hover:text-white disabled:pointer-events-none disabled:opacity-40"
					onClick={() =>
						onChange(
							setAt(template, fieldsPath, [
								...(Array.isArray(fields) ? fields : []),
								{ name: "", value: "", inline: false }
							]) as Template
						)
					}
				>
					<Plus aria-hidden="true" className="size-4" />
					Add field
				</button>
			</div>

			<div className="flex items-center gap-1">
				<PartSettings
					label={`${name} time`}
					title="Time"
					owns={problem => isWithin(problem, [...path, "timestamp"])}
					description="Shown beside the footer, in each reader's own time zone."
					icon={CalendarClock}
					isSet={timestamp !== undefined}
				>
					<div className="grid gap-2">
						{(
							[
								[undefined, "No time"],
								["${current_timestamp}", "When it's sent"]
							] as const
						).map(([value, text]) => (
							<button
								key={text}
								type="button"
								aria-pressed={timestamp === value}
								className="flex h-10 items-center rounded-[5px] bg-secondary px-3 text-left text-[15px] transition-colors hover:bg-control-hover aria-pressed:bg-primary/20 aria-pressed:text-mist"
								onClick={() =>
									onChange(
										setAt(
											template,
											[...path, "timestamp"],
											value
										) as Template
									)
								}
							>
								{text}
							</button>
						))}
					</div>
					<PopoverText
						context={context}
						path={[...path, "timestamp"]}
						label="Or a time of your own"
						placeholder="2026-01-01T12:00:00Z or a variable"
					/>
				</PartSettings>
				<div className="min-w-0 flex-1">
					<CanvasText
						context={context}
						path={[...path, "footer", "text"]}
						label={`${name} footer`}
						placeholder="Footer"
						limit={Limits.footer}
						className="text-[12.5px]"
					/>
				</div>
				<PartSettings
					label={`${name} footer settings`}
					title="Footer"
					owns={problem => isWithin(problem, [...path, "footer"])}
					description="The small line at the bottom."
				>
					<PopoverText
						context={context}
						path={[...path, "footer", "icon_url"]}
						label="Icon link"
						placeholder="https://…"
					/>
				</PartSettings>
			</div>
		</article>
	);
}

function FieldList({
	context,
	path
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
}) {
	const fields = getAt(context.template, path);

	if (fields === undefined) return null;

	if (!Array.isArray(fields))
		return (
			<LogicEntry context={context} path={path} noun="the fields">
				{inner =>
					isObject(getAt(context.template, inner)) ? (
						<FieldRow context={context} path={inner} label="Each field" />
					) : (
						<RawNote onOpenRaw={context.onOpenRaw}>
							These fields are written in Raw.
						</RawNote>
					)
				}
			</LogicEntry>
		);

	if (!fields.length) return null;

	return (
		<AnimatedList
			items={fields}
			onRemoved={index =>
				context.onChange(
					setAt(context.template, [...path, index], undefined) as Template
				)
			}
		>
			{(index, remove) => (
				<LogicEntry context={context} path={[...path, index]} noun="this field">
					{inner =>
						isObject(getAt(context.template, inner)) &&
						logicKind(getAt(context.template, inner)) === "object" ? (
							<FieldRow
								context={context}
								path={inner}
								label={`Field ${index + 1}`}
								entry={{
									listPath: path,
									index,
									count: fields.length,
									onRemove: remove
								}}
							/>
						) : (
							<RawNote onOpenRaw={context.onOpenRaw}>
								Field {index + 1} is written in Raw.
							</RawNote>
						)
					}
				</LogicEntry>
			)}
		</AnimatedList>
	);
}

function FieldRow({
	context,
	path,
	label,
	entry
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly label: string;
	/** Its place in the list, when it has one. */
	readonly entry?: {
		readonly listPath: TemplatePath;
		readonly index: number;
		readonly count: number;
		readonly onRemove: () => void;
	};
}) {
	const { template, onChange } = context;
	const field = getAt(template, path) as Template;

	return (
		<div className="flex items-start gap-1 py-1">
			<div className="grid min-w-0 flex-1">
				<CanvasText
					context={context}
					path={[...path, "name"]}
					label={`${label} name`}
					placeholder={`${label} name`}
					limit={Limits.fieldName}
					className="text-[14px] font-semibold text-white"
				/>
				<CanvasText
					context={context}
					path={[...path, "value"]}
					label={`${label} value`}
					placeholder={`${label} value`}
					limit={Limits.fieldValue}
					multiline
					className="text-[14px]"
				/>
			</div>
			<PartSettings
				label={`${label} settings`}
				title={label}
				owns={problem =>
					isWithin(problem, [...path, "inline"]) ||
					(entry !== undefined &&
						isLogicProblem(problem, [...entry.listPath, entry.index]))
				}
			>
				<label className="flex items-center justify-between gap-4">
					<span className="grid gap-0.5">
						<span className="text-[15px] font-medium">Side by side</span>
						<span className="text-[14px] text-muted-foreground">
							Sits next to other side-by-side fields, up to three in a row.
						</span>
					</span>
					<Switch
						checked={field.inline === true}
						onCheckedChange={inline =>
							onChange(
								setAt(template, [...path, "inline"], inline) as Template
							)
						}
					/>
				</label>
				{entry ? (
					<>
						<div className="flex gap-2">
							{(
								[
									[-1, "Move up", ArrowUp],
									[1, "Move down", ArrowDown]
								] as const
							).map(([step, text, Icon]) => (
								<button
									key={text}
									type="button"
									disabled={
										entry.index + step < 0 ||
										entry.index + step >= entry.count
									}
									className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-[5px] bg-secondary text-[15px] transition-colors hover:bg-control-hover disabled:opacity-40"
									onClick={() =>
										onChange(
											moveAt(
												template,
												entry.listPath,
												entry.index,
												entry.index + step
											)
										)
									}
								>
									<Icon aria-hidden="true" className="size-4" />
									{text}
								</button>
							))}
						</div>
						<div className="grid gap-2 border-t border-white/[0.06] pt-4">
							<span className="text-[14.5px] font-medium">When it shows</span>
							<LogicControls
								context={context}
								path={[...entry.listPath, entry.index]}
								noun="this field"
							/>
						</div>
						<button
							type="button"
							className="inline-flex h-10 items-center justify-center gap-2 rounded-[5px] text-[15px] font-medium text-destructive transition-colors hover:bg-destructive/10"
							onClick={entry.onRemove}
						>
							<Trash2 aria-hidden="true" className="size-4" />
							Remove field
						</button>
					</>
				) : null}
			</PartSettings>
		</div>
	);
}

const MENTION_TYPES = [
	["users", "Members", "Mentions of members, such as the person who ran it."],
	["roles", "Roles", "Mentions of roles."],
	["everyone", "@everyone and @here", "Pings the whole server."]
] as const;

/**
 * Who the message can ping.
 */
function MessageOptions({ context }: { readonly context: CanvasContext }) {
	const { template, onChange } = context;
	const parse = getAt(template, ["allowed_mentions", "parse"]);
	const allowed = Array.isArray(parse) ? (parse as string[]) : [];
	const isCustom = isObject(template.allowed_mentions) && !Array.isArray(parse);

	return (
		<Popover>
			<PopoverTrigger asChild>
				<button
					type="button"
					className="ml-auto inline-flex h-9 items-center gap-1.5 rounded-[5px] px-3 text-[14.5px] text-[#b5bac1] transition-colors hover:bg-white/[0.06] hover:text-white data-[state=open]:bg-white/[0.08] data-[state=open]:text-white"
				>
					<SlidersHorizontal aria-hidden="true" className="size-4" />
					Pings
				</button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				sideOffset={6}
				collisionPadding={12}
				className="grid w-[min(380px,calc(100vw-32px))] gap-3 rounded-[8px] border-0 bg-card p-4 shadow-[0_16px_40px_rgb(0_0_0/0.55)]"
			>
				<div className="grid gap-0.5">
					<span className="text-[16px] font-semibold">Who it can ping</span>
					<span className="text-[14.5px] text-muted-foreground">
						{template.allowed_mentions === undefined
							? "Not chosen for this message yet, so the bot's default applies until you pick."
							: "Mentions of anything else still show, they just don't notify anyone."}
					</span>
				</div>
				{isCustom ? (
					<span className="text-[14.5px] text-muted-foreground">
						This message lists who it pings in Raw. Change it there.
					</span>
				) : (
					MENTION_TYPES.map(([type, label, description]) => (
						<label key={type} className="flex items-center justify-between gap-4">
							<span className="grid gap-0.5">
								<span className="text-[15px] font-medium">{label}</span>
								<span className="text-[14px] text-muted-foreground">
									{description}
								</span>
							</span>
							<Switch
								checked={allowed.includes(type)}
								onCheckedChange={checked =>
									onChange(
										setAt(
											template,
											["allowed_mentions", "parse"],
											checked
												? [...allowed, type]
												: allowed.filter(
														entry => entry !== type
													)
										) as Template
									)
								}
							/>
						</label>
					))
				)}
			</PopoverContent>
		</Popover>
	);
}
