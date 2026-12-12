import type { ResponseBody } from "@repaint/responses";
import { ChevronDown, ExternalLink, File } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { cn } from "@/lib/Utils";

import { colorToHex, isObject } from "./Template";

/**
 * Discord's dark theme, so the canvas and preview look like the message people will get.
 */
export const DISCORD = {
	message: "bg-[#313338] text-[#dbdee1]",
	embed: "bg-[#2b2d31]",
	muted: "text-[#949ba4]",
	link: "text-[#00a8fc]"
} as const;

/**
 * The message's frame: Repaint's avatar and name beside the message.
 */
export function DiscordFrame({
	children,
	className
}: {
	readonly children: ReactNode;
	readonly className?: string;
}) {
	return (
		<div
			className={cn(
				"flex min-w-0 gap-4 rounded-[8px] px-4 py-4 max-sm:gap-3 max-sm:px-3",
				DISCORD.message,
				className
			)}
		>
			<img
				src="/branding/repaint.png"
				alt=""
				className="mt-0.5 size-10 shrink-0 rounded-full max-[359px]:hidden"
			/>
			<div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] content-start gap-1">
				<div className="flex items-center gap-1.5">
					<span className="text-[16px] font-semibold text-white">Repaint</span>
					<span className="rounded-[3px] bg-[#5865f2] px-1 py-px text-[11px] leading-[15px] font-semibold text-white">
						APP
					</span>
					<span className={cn("ml-1 text-[12.5px]", DISCORD.muted)}>
						Today at 12:00
					</span>
				</div>
				{children}
			</div>
		</div>
	);
}

function safeUrl(value: unknown): string {
	try {
		const parsed = new URL(String(value));

		return parsed.protocol === "https:" ? parsed.href : "";
	} catch {
		return "";
	}
}

export function Picture({
	src,
	alt,
	className
}: {
	src: unknown;
	alt: string;
	className?: string;
}) {
	const url = safeUrl(src);

	if (url)
		return (
			<img
				src={url}
				alt={alt}
				loading="lazy"
				referrerPolicy="no-referrer"
				className={className}
			/>
		);

	return src ? (
		<span className={cn("rounded-[4px] bg-black/20 px-2 py-1 text-[13px]", DISCORD.muted)}>
			{alt || "Picture can't be shown"}
		</span>
	) : null;
}

function formatTimestamp(seconds: string, style = "f"): string {
	const date = new Date(Number(seconds) * 1_000);

	if (Number.isNaN(date.getTime())) return "Invalid time";
	if (style === "R") {
		const delta = (date.getTime() - Date.now()) / 1_000;
		const [unit, size] = (
			[
				["day", 86_400],
				["hour", 3_600],
				["minute", 60],
				["second", 1]
			] as const
		).find(([, length]) => Math.abs(delta) >= length) ?? ["second", 1];

		return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(
			Math.round(delta / size),
			unit
		);
	}

	const options: Record<string, Intl.DateTimeFormatOptions> = {
		t: { timeStyle: "short" },
		T: { timeStyle: "medium" },
		d: { dateStyle: "short" },
		D: { dateStyle: "long" },
		F: { dateStyle: "full", timeStyle: "short" }
	};

	return new Intl.DateTimeFormat(
		undefined,
		options[style] ?? { dateStyle: "long", timeStyle: "short" }
	).format(date);
}

const INLINE =
	/\\[^\n]|```[^\n]*\n?[\s\S]*?```|`[^`\n]+`|\*\*[\s\S]+?\*\*|__[\s\S]+?__|~~[\s\S]+?~~|\|\|[\s\S]+?\|\||\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\]\([^\s)]+\)|<@!?\d+>|<@&\d+>|<#\d+>|<t:\d+(?::[tTdDfFR])?>|<a?:\w+:\d+>|https?:\/\/[^\s<>]+|@everyone|@here/g;

const MENTION = "rounded-[3px] bg-[#5865f2]/30 px-0.5 font-medium text-[#c9cdfb]";

/**
 * Discord's inline markdown as React elements. Text is never parsed as HTML.
 */
export function inlineMarkdown(source: string, depth = 0): ReactNode[] {
	if (depth > 6) return [source];

	const nodes: ReactNode[] = [];
	let cursor = 0;
	const inner = (text: string) => inlineMarkdown(text, depth + 1);

	for (const match of source.matchAll(INLINE)) {
		const token = match[0];
		const key = `${depth}-${match.index}`;

		if (match.index > cursor) nodes.push(source.slice(cursor, match.index));
		cursor = match.index + token.length;

		if (token.startsWith("\\")) nodes.push(token.slice(1));
		else if (token.startsWith("```")) {
			const code = token.slice(3, -3);
			const split = code.indexOf("\n");
			const body =
				split >= 0 && /^[\w+-]*$/.test(code.slice(0, split))
					? code.slice(split + 1)
					: code;

			nodes.push(
				<pre
					key={key}
					className="my-1 overflow-x-auto rounded-[4px] border border-black/30 bg-[#2b2d31] p-2 font-mono text-[13.5px]"
				>
					{body}
				</pre>
			);
		} else if (token.startsWith("`"))
			nodes.push(
				<code
					key={key}
					className="rounded-[3px] bg-[#2b2d31] px-1 py-px font-mono text-[0.85em]"
				>
					{token.slice(1, -1)}
				</code>
			);
		else if (token.startsWith("**"))
			nodes.push(<strong key={key}>{inner(token.slice(2, -2))}</strong>);
		else if (token.startsWith("__")) nodes.push(<u key={key}>{inner(token.slice(2, -2))}</u>);
		else if (token.startsWith("~~")) nodes.push(<s key={key}>{inner(token.slice(2, -2))}</s>);
		else if (token.startsWith("||"))
			nodes.push(
				<span
					key={key}
					className="rounded-[3px] bg-[#1e1f22] px-0.5 text-transparent hover:text-inherit"
				>
					{inner(token.slice(2, -2))}
				</span>
			);
		else if (token.startsWith("*") || token.startsWith("_"))
			nodes.push(<em key={key}>{inner(token.slice(1, -1))}</em>);
		else if (token.startsWith("[")) {
			const [, label = "", href = ""] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token) ?? [];
			const url = safeUrl(href);

			nodes.push(
				url ? (
					<a
						key={key}
						href={url}
						target="_blank"
						rel="noopener noreferrer"
						className={cn(DISCORD.link, "hover:underline")}
					>
						{inner(label)}
					</a>
				) : (
					token
				)
			);
		} else if (token.startsWith("<@&"))
			nodes.push(
				<span key={key} className={MENTION}>
					@role
				</span>
			);
		else if (token.startsWith("<@"))
			nodes.push(
				<span key={key} className={MENTION}>
					@member
				</span>
			);
		else if (token.startsWith("<#"))
			nodes.push(
				<span key={key} className={MENTION}>
					# channel
				</span>
			);
		else if (token.startsWith("<t:")) {
			const [, seconds = "", style] = /<t:(\d+)(?::([tTdDfFR]))?>/.exec(token) ?? [];

			nodes.push(
				<span key={key} className="rounded-[3px] bg-white/[0.06] px-0.5">
					{formatTimestamp(seconds, style)}
				</span>
			);
		} else if (/^<a?:/.test(token)) {
			const [, animated, name = "", id = ""] = /<(a?):(\w+):(\d+)>/.exec(token) ?? [];

			nodes.push(
				<Picture
					key={key}
					src={`https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "png"}?size=48`}
					alt={`:${name}:`}
					className="inline-block size-[1.375em] align-[-0.3em] object-contain"
				/>
			);
		} else if (token.startsWith("http"))
			nodes.push(
				<a
					key={key}
					href={safeUrl(token)}
					target="_blank"
					rel="noopener noreferrer"
					className={cn(DISCORD.link, "hover:underline")}
				>
					{token}
				</a>
			);
		else
			nodes.push(
				<span key={key} className={MENTION}>
					{token}
				</span>
			);
	}

	if (cursor < source.length) nodes.push(source.slice(cursor));

	return nodes;
}

/**
 * Discord's block markdown: headings, subtext, quotes, and lists, line by line.
 */
export function Markdown({
	source,
	className
}: {
	readonly source: string;
	readonly className?: string;
}) {
	const lines = source.split("\n");

	return (
		<div className={cn("leading-[1.375] break-words whitespace-pre-wrap", className)}>
			{lines.map((line, index) => {
				const last = index === lines.length - 1;
				const end = last ? null : "\n";
				const heading = /^(#{1,3}) (.*)$/.exec(line);

				if (heading) {
					const size = ["text-[24px]", "text-[20px]", "text-[16px]"][
						heading[1]!.length - 1
					];

					return (
						<div key={index} className={cn("my-1 font-bold text-white", size)}>
							{inlineMarkdown(heading[2]!)}
						</div>
					);
				}
				if (line.startsWith("-# "))
					return (
						<div key={index} className={cn("text-[12.5px]", DISCORD.muted)}>
							{inlineMarkdown(line.slice(3))}
						</div>
					);
				if (line.startsWith("> "))
					return (
						<div key={index} className="border-l-4 border-[#4e5058] pl-3">
							{inlineMarkdown(line.slice(2))}
						</div>
					);
				if (/^[-*] /.test(line))
					return (
						<div key={index} className="pl-4 -indent-3">
							{"• "}
							{inlineMarkdown(line.slice(2))}
						</div>
					);

				return (
					<Fragment key={index}>
						{inlineMarkdown(line)}
						{end}
					</Fragment>
				);
			})}
		</div>
	);
}

function Embed({ embed }: { readonly embed: Record<string, unknown> }) {
	const author = isObject(embed.author) ? embed.author : null;
	const footer = isObject(embed.footer) ? embed.footer : null;
	const fields = Array.isArray(embed.fields) ? embed.fields.filter(isObject) : [];
	const link = (text: string, href: unknown) =>
		safeUrl(href) ? (
			<a
				href={safeUrl(href)}
				target="_blank"
				rel="noopener noreferrer"
				className={cn(DISCORD.link, "hover:underline")}
			>
				{text}
			</a>
		) : (
			text
		);

	return (
		<article
			className={cn(
				"grid max-w-[520px] min-w-0 grid-cols-[minmax(0,1fr)] gap-2 [overflow-wrap:anywhere] rounded-[4px] border-l-4 py-3 pr-4 pl-3",
				DISCORD.embed
			)}
			style={{ borderLeftColor: colorToHex(embed.color) ?? "#1e1f22" }}
		>
			<div className="flex gap-4">
				<div className="grid min-w-0 flex-1 content-start gap-2">
					{author ? (
						<div className="flex items-center gap-2 text-[14px] font-semibold text-white">
							<Picture
								src={author.icon_url}
								alt=""
								className="size-6 rounded-full"
							/>
							{link(String(author.name ?? ""), author.url)}
						</div>
					) : null}
					{typeof embed.title === "string" && embed.title ? (
						<div className="text-[16px] font-semibold text-white">
							{link(embed.title, embed.url)}
						</div>
					) : null}
					{typeof embed.description === "string" && embed.description ? (
						<Markdown source={embed.description} className="text-[14px]" />
					) : null}
					{fields.length ? (
						<div className="grid grid-cols-3 gap-x-4 gap-y-2">
							{fields.map((field, index) => (
								<div
									key={index}
									className={cn(
										"min-w-0 text-[14px]",
										field.inline ? "col-span-1" : "col-span-3"
									)}
								>
									<div className="font-semibold text-white">
										{inlineMarkdown(String(field.name ?? ""))}
									</div>
									<Markdown source={String(field.value ?? "")} />
								</div>
							))}
						</div>
					) : null}
				</div>
				{isObject(embed.thumbnail) ? (
					<Picture
						src={embed.thumbnail.url}
						alt="Thumbnail"
						className="size-20 shrink-0 rounded-[4px] object-cover"
					/>
				) : null}
			</div>
			{isObject(embed.image) ? (
				<Picture
					src={embed.image.url}
					alt="Image"
					className="max-h-[300px] rounded-[4px] object-contain"
				/>
			) : null}
			{footer || embed.timestamp ? (
				<div className={cn("flex items-center gap-2 text-[12.5px]", DISCORD.muted)}>
					{footer ? (
						<Picture
							src={footer.icon_url}
							alt=""
							className="size-5 rounded-full"
						/>
					) : null}
					<span>
						{String(footer?.text ?? "")}
						{footer?.text && embed.timestamp ? " • " : ""}
						{embed.timestamp
							? new Date(String(embed.timestamp)).toLocaleString()
							: ""}
					</span>
				</div>
			) : null}
		</article>
	);
}

export const BUTTON_STYLES: Record<number, string> = {
	1: "bg-[#5865f2] text-white",
	2: "bg-[#4e5058] text-white",
	3: "bg-[#248046] text-white",
	4: "bg-[#da373c] text-white",
	5: "bg-[#4e5058] text-white",
	6: "bg-[#4e5058] text-white"
};

function Component({ value, depth = 0 }: { readonly value: unknown; readonly depth?: number }) {
	if (!isObject(value) || depth > 8) return null;

	const children = Array.isArray(value.components) ? value.components : [];
	const list = (
		<>
			{children.map((child, index) => (
				<Component key={index} value={child} depth={depth + 1} />
			))}
		</>
	);

	switch (value.type) {
		case 1:
			return <div className="flex flex-wrap gap-2">{list}</div>;
		case 2: {
			const emoji = isObject(value.emoji) ? value.emoji : null;

			return (
				<span
					className={cn(
						"inline-flex h-8 items-center gap-1.5 rounded-[3px] px-4 text-[14px] font-medium",
						BUTTON_STYLES[Number(value.style)] ?? BUTTON_STYLES[2],
						value.disabled ? "opacity-50" : ""
					)}
				>
					{emoji?.name && !emoji.id ? String(emoji.name) : null}
					{String(value.label ?? "")}
					{value.style === 5 ? (
						<ExternalLink aria-hidden="true" className="size-3.5" />
					) : null}
				</span>
			);
		}
		case 3:
		case 5:
		case 6:
		case 7:
		case 8:
			return (
				<div className="flex h-10 max-w-[400px] items-center justify-between rounded-[4px] border border-black/30 bg-[#1e1f22] px-3 text-[14px] text-[#949ba4]">
					{String(value.placeholder || "Make a selection")}
					<ChevronDown aria-hidden="true" className="size-4" />
				</div>
			);
		case 9:
			return (
				<div className="flex items-start gap-4">
					<div className="grid flex-1 gap-1">{list}</div>
					<Component value={value.accessory} depth={depth + 1} />
				</div>
			);
		case 10:
			return <Markdown source={String(value.content ?? "")} />;
		case 11:
			return (
				<Picture
					src={isObject(value.media) ? value.media.url : ""}
					alt={String(value.description || "Thumbnail")}
					className="size-20 rounded-[4px] object-cover"
				/>
			);
		case 12:
			return (
				<div className="grid max-w-[520px] grid-cols-2 gap-1">
					{(Array.isArray(value.items) ? value.items.filter(isObject) : []).map(
						(item, index, items) => (
							<Picture
								key={index}
								src={isObject(item.media) ? item.media.url : ""}
								alt={String(item.description || "Picture")}
								className={cn(
									"w-full rounded-[4px] object-cover",
									items.length === 1 && "col-span-2"
								)}
							/>
						)
					)}
				</div>
			);
		case 13:
			return (
				<div className="flex h-14 max-w-[400px] items-center gap-2 rounded-[8px] border border-black/30 bg-[#2b2d31] px-3 text-[14px]">
					<File aria-hidden="true" className="size-6 text-[#949ba4]" />
					{String((isObject(value.file) ? value.file.url : "") || "file")
						.split("/")
						.at(-1)}
				</div>
			);
		case 14:
			return (
				<div
					className={cn(
						value.divider === false ? "" : "border-t border-white/[0.08]",
						value.spacing === 2 ? "my-3" : "my-1"
					)}
				/>
			);
		case 17:
			return (
				<div
					className={cn(
						"grid max-w-[520px] min-w-0 grid-cols-[minmax(0,1fr)] gap-2 [overflow-wrap:anywhere] rounded-[8px] border border-white/[0.06] p-4",
						DISCORD.embed
					)}
					style={
						colorToHex(value.accent_color)
							? { borderLeft: `4px solid ${colorToHex(value.accent_color)}` }
							: undefined
					}
				>
					{list}
				</div>
			);
		default:
			return null;
	}
}

/**
 * A rendered message, as Discord would show it. Buttons and menus are drawn, not run.
 */
export function DiscordPreview({
	body,
	files = []
}: {
	readonly body: ResponseBody;
	readonly files?: readonly string[];
}) {
	const flags = Number(body.flags ?? 0);

	return (
		<DiscordFrame>
			{body.content ? <Markdown source={body.content} className="text-[15.5px]" /> : null}
			{files.map(name => (
				<div
					key={name}
					className="flex h-14 max-w-[400px] items-center gap-2 rounded-[8px] border border-black/30 bg-[#2b2d31] px-3 text-[14px]"
				>
					<File aria-hidden="true" className="size-6 text-[#949ba4]" />
					{name}
				</div>
			))}
			{flags & 4
				? null
				: (body.embeds ?? []).map((embed, index) => (
						<Embed
							key={index}
							embed={embed as unknown as Record<string, unknown>}
						/>
					))}
			{(body.components ?? []).map((component, index) => (
				<Component key={index} value={component} />
			))}
			{flags & 64 ? (
				<span className={cn("text-[12.5px]", DISCORD.muted)}>
					Only you can see this
				</span>
			) : null}
		</DiscordFrame>
	);
}
