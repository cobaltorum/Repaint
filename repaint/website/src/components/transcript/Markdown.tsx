import { DiscordMention, DiscordSpoiler } from "@skyra/discord-components-react";
import { SimpleMarkdown, rulesExtended } from "discord-markdown-parser";
import { Fragment, type ReactNode } from "react";

import { applyDiscordTheme } from "@/components/transcript/DiscordTheme";
import { Emoji } from "@/components/transcript/Emoji";
import { safeLink } from "@/components/transcript/Links";
import { CodeBlock } from "@/components/transcript/CodeBlock";

/**
 * A parser-owned AST node. Optional properties are narrowed before rendering.
 */
interface MarkdownNode {
	/**
	 * The Discord markdown rule that produced this node.
	 */
	type: string;

	/**
	 * Rule-specific data; never interpreted as HTML.
	 */
	[key: string]: unknown;
}

/**
 * The upstream list rule, adapted to Discord's otherwise inline message grammar.
 */
const ListRule = SimpleMarkdown.defaultRules.list;

/**
 * Keeps inline formatting inside list items and separates ordered/unordered groups.
 * Code blocks and the remaining Discord syntax continue to use the library's rules.
 */
const MarkdownRules = {
	...rulesExtended,
	list: {
		...ListRule,
		/**
		 * Matches one ordered or unordered list without combining adjacent list kinds.
		 *
		 * @param source - The unparsed markdown remaining in the message.
		 * @param state - The parser context, copied to enable block-list matching.
		 * @param previous - The previous capture supplied by the markdown parser.
		 * @returns A compatible list capture, or null when no list begins here.
		 */
		match(source, state, previous) {
			// A whitespace token after a mention or formatting is still mid-line.
			if (previous && !/\n *$/.test(previous)) return null;
			if (/^ *\+ /.test(source)) return null;

			const capture = ListRule.match(source, { ...state, inline: false }, previous);
			const content = capture?.[0];
			if (!capture || !content) return null;

			const indentation = capture[1]?.length ?? 0;
			const ordered = (capture[2]?.length ?? 0) > 1;

			for (const line of content.matchAll(/^([^\n]*)(?:\n|$)/gm)) {
				if (line.index === 0 || !line[1]!.trim()) continue;

				const spaces = /^ */.exec(line[1]!)![0].length;
				if (spaces > indentation) continue;

				const marker = /^ *([*-]|\d+\.) +/.exec(line[1]!);
				if (spaces === indentation && marker && marker[1]!.length > 1 === ordered)
					continue;

				// Discord ends a list at unindented prose instead of consuming a lazy continuation.
				capture[0] = content.slice(0, line.index);
				break;
			}

			return capture;
		},
		/**
		 * Parses list items while retaining Discord's inline formatting within them.
		 *
		 * @param capture - The list matched by the upstream rule.
		 * @param nestedParse - The parser used for each list item's nested content.
		 * @param state - The current list and inline parsing context.
		 * @returns The upstream list node with recursively parsed item contents.
		 */
		parse(capture, nestedParse, state) {
			return ListRule.parse(
				capture,
				(source, childState) => nestedParse(source, { ...childState, inline: true }),
				state
			);
		}
	}
} satisfies Parameters<typeof SimpleMarkdown.parserFor>[0];

const parseMarkdown = SimpleMarkdown.parserFor(MarkdownRules);

/**
 * Embed field values retain inline formatting, lists, and quotes, but cannot contain headings.
 */
const parseFieldMarkdown = SimpleMarkdown.parserFor({
	...MarkdownRules,
	heading: {
		...rulesExtended.heading!,
		match: () => null
	}
});

/**
 * Titles and field names support inline emphasis without block layouts or nested links.
 */
const parseInlineMarkdown = SimpleMarkdown.parserFor({
	...MarkdownRules,
	heading: { ...rulesExtended.heading!, match: () => null },
	subtext: { ...rulesExtended.subtext!, match: () => null },
	list: { ...MarkdownRules.list, match: () => null },
	blockQuote: { ...rulesExtended.blockQuote!, match: () => null },
	codeBlock: { ...rulesExtended.codeBlock!, match: () => null },
	link: { ...rulesExtended.link!, match: () => null },
	url: { ...rulesExtended.url!, match: () => null },
	autolink: { ...rulesExtended.autolink!, match: () => null }
});

/**
 * Renders Discord markdown into React elements, never an HTML string.
 *
 * @param props - The original text and captured mention names.
 * @param props.text - Message, embed, or component markdown to parse.
 * @param props.mentions - Names captured for user, role, and channel mentions.
 * @param props.context - Embed field values disable headings; other text uses message formatting.
 * @returns React fragments containing formatted text, safe links, and Discord-specific elements.
 */
export function Markdown({
	text,
	mentions,
	context = "message"
}: {
	text: string;
	mentions: Record<string, string>;
	context?: "message" | "embedDescription" | "embedField" | "component" | "inline" | "reply";
}): ReactNode {
	const parse =
		context === "inline"
			? parseInlineMarkdown
			: context === "embedField"
				? parseFieldMarkdown
				: parseMarkdown;
	const nodes = parse(text, { inline: true });
	const emojiCount = nodes.filter(
		node => node.type === "emoji" || node.type === "twemoji"
	).length;
	const jumbo =
		context === "message" &&
		emojiCount > 0 &&
		emojiCount <= 30 &&
		nodes.every(
			node =>
				node.type === "emoji" ||
				node.type === "twemoji" ||
				(node.type === "text" &&
					typeof node.content === "string" &&
					!node.content.trim())
		);

	return (
		<span className={`markdown markdown-${context}${jumbo ? " markdown-jumbo" : ""}`}>
			{renderNodes({ nodes, mentions, depth: 0, compact: context === "reply" })}
		</span>
	);
}

/**
 * Converts a bounded AST subtree using safe links and text-only fallback behavior.
 *
 * @param data - The AST subtree, captured mentions, recursion depth, and reply-preview mode.
 * @returns Rendered fragments, or a nesting-limit notice for excessively deep input.
 */
function renderNodes(data: {
	nodes: readonly MarkdownNode[];
	mentions: Record<string, string>;
	depth: number;
	compact?: boolean;
}): ReactNode {
	const { nodes, mentions, depth, compact = false } = data;
	if (depth > 32) return "[Formatting is too deeply nested]";

	return nodes.map((node, index) => {
		const content = typeof node.content === "string" ? node.content : "";
		const children = Array.isArray(node.content)
			? renderNodes({ nodes: node.content, mentions, depth: depth + 1, compact })
			: content;
		let result: ReactNode;

		switch (node.type) {
			case "strong":
				result = <strong>{children}</strong>;
				break;
			case "em":
				result = <em>{children}</em>;
				break;
			case "underline":
				result = <u>{children}</u>;
				break;
			case "strikethrough":
				result = <s>{children}</s>;
				break;
			case "spoiler":
				result = <DiscordSpoiler>{children}</DiscordSpoiler>;
				break;
			case "inlineCode":
				result = <code>{content}</code>;
				break;
			case "codeBlock":
				result = compact ? (
					<code>{content.replace(/\s+/g, " ")}</code>
				) : (
					<CodeBlock
						text={content}
						language={typeof node.lang === "string" ? node.lang : undefined}
					/>
				);
				break;
			case "blockQuote":
				result = compact ? <>{children} </> : <blockquote>{children}</blockquote>;
				break;
			case "br":
			case "newline":
				result = compact ? " " : <br />;
				break;
			case "heading": {
				if (compact) {
					result = <>{children} </>;
					break;
				}
				const level = node.level === 2 || node.level === 3 ? node.level : 1;
				result = (
					<strong
						className={`markdown-heading heading-${level}`}
						role="heading"
						aria-level={level}
					>
						{children}
					</strong>
				);
				break;
			}
			case "list": {
				const items = Array.isArray(node.items) ? node.items : [];
				const rendered = items.map((item, itemIndex) => (
					<li key={itemIndex}>
						{Array.isArray(item)
							? renderNodes({
									nodes: item,
									mentions,
									depth: depth + 1,
									compact
								})
							: null}
					</li>
				));
				const start =
					typeof node.start === "number" && Number.isSafeInteger(node.start)
						? node.start
						: undefined;
				result = compact ? (
					items.map((item, itemIndex) => (
						<Fragment key={itemIndex}>
							{itemIndex > 0 ? " " : null}
							{Array.isArray(item)
								? renderNodes({
										nodes: item,
										mentions,
										depth: depth + 1,
										compact: true
									})
								: null}
						</Fragment>
					))
				) : node.ordered ? (
					<ol start={start}>{rendered}</ol>
				) : (
					<ul>{rendered}</ul>
				);
				break;
			}
			case "subtext":
				result = compact ? (
					<>{children} </>
				) : (
					<small className="subtext">{children}</small>
				);
				break;
			case "user":
			case "role":
			case "channel": {
				const id = String(node.id ?? "");
				result = (
					<DiscordMention
						ref={applyDiscordTheme}
						type={
							node.type === "role"
								? "role"
								: node.type === "channel"
									? "channel"
									: "user"
						}
					>
						{mentions[id] ?? id}
					</DiscordMention>
				);
				break;
			}
			case "everyone":
			case "here":
				result = <DiscordMention ref={applyDiscordTheme}>{node.type}</DiscordMention>;
				break;
			case "slashCommand":
				result = (
					<DiscordMention ref={applyDiscordTheme} type="slash">
						{[node.name, node.subcommandGroup, node.subcommand]
							.filter(value => typeof value === "string" && value)
							.join(" ") || "command"}
					</DiscordMention>
				);
				break;
			case "emoji": {
				const id = String(node.id ?? "");
				result = /^\d{17,20}$/.test(id) ? (
					<Emoji
						id={id}
						name={String(node.name ?? "emoji")}
						animated={Boolean(node.animated)}
					/>
				) : (
					children
				);
				break;
			}
			case "twemoji":
				result = <Emoji name={String(node.name ?? "")} />;
				break;
			case "guildNavigation": {
				const navigation = String(node.navigation ?? "");
				const label =
					navigation === "customize"
						? "Customize Community"
						: navigation === "browse"
							? "Channels & Roles"
							: navigation === "guide"
								? "Server Guide"
								: "Linked Roles";
				const type =
					navigation === "customize"
						? "customize-community"
						: navigation === "guide"
							? "server-guide"
							: "channels-and-roles";
				result = (
					<DiscordMention ref={applyDiscordTheme} type={type}>
						{label}
					</DiscordMention>
				);
				break;
			}
			case "timestamp": {
				const timestamp = Number(node.timestamp) * 1_000;
				result =
					Number.isFinite(timestamp) && Math.abs(timestamp) < 8.64e15 ? (
						<time
							className="discord-time"
							dateTime={new Date(timestamp).toISOString()}
							title={new Date(timestamp).toLocaleString()}
						>
							{formatTimestamp(timestamp, String(node.format ?? "f"))}
						</time>
					) : (
						`<t:${String(node.timestamp)}${node.format ? `:${String(node.format)}` : ""}>`
					);
				break;
			}
			case "link":
			case "url":
			case "autolink": {
				if (compact) {
					result = children;
					break;
				}

				const url = safeLink(typeof node.target === "string" ? node.target : null);
				result = url ? (
					<a href={url} target="_blank" rel="noopener noreferrer">
						{children || url}
					</a>
				) : (
					children
				);
				break;
			}
			default:
				result = children || (typeof node.name === "string" ? node.name : "");
		}

		return <Fragment key={index}>{result}</Fragment>;
	});
}

/**
 * Formats Discord's timestamp styles in the reader's locale.
 *
 * @param timestamp - A finite Unix timestamp in milliseconds within JavaScript's date range.
 * @param format - Discord's t, T, d, D, f, F, or R style; unknown styles use the long date fallback.
 * @returns The localized date/time, or a relative duration for the R style.
 */
function formatTimestamp(timestamp: number, format: string): string {
	const date = new Date(timestamp);
	if (format === "R") {
		const seconds = (timestamp - Date.now()) / 1_000;
		const units = [
			[31_536_000, "year"],
			[2_592_000, "month"],
			[86_400, "day"],
			[3_600, "hour"],
			[60, "minute"],
			[1, "second"]
		] as const;
		const [size, unit] = units.find(([size]) => Math.abs(seconds) >= size) ?? units[5];

		return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(
			Math.round(seconds / size),
			unit
		);
	}
	if (format === "t" || format === "T")
		return date.toLocaleTimeString(undefined, {
			timeStyle: format === "t" ? "short" : "medium"
		});
	if (format === "d" || format === "D")
		return date.toLocaleDateString(undefined, {
			dateStyle: format === "d" ? "short" : "long"
		});
	return date.toLocaleString(undefined, {
		...(format === "F" ? { weekday: "long" as const } : {}),
		year: "numeric",
		month: format === "F" ? "long" : "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit"
	});
}
