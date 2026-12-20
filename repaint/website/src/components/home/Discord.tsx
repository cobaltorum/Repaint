import type { CSSProperties, ReactNode } from "react";
import { DiscordMention, DiscordMessage, DiscordMessages } from "@skyra/discord-components-react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/Utils";
import { applyDiscordTheme } from "./DiscordTheme";

/*
 * Discord, drawn 1:1. Messages and mentions are Skyra's Discord components, the same ones the
 * transcript viewer uses. Show them inside `.discord` (globals.css), which has Discord's colours.
 */

/**
 * Discord's default avatar, by its number (0 to 5), served from the site so no visitor's browser
 * asks Discord for it.
 */
export const defaultAvatar = (index: number) => `/discord/avatars/${index % 6}.png`;

/**
 * Someone in the demo server.
 */
export interface Member {
	readonly name: string;
	/** The name's colour, from their top role, or Discord's default. */
	readonly color?: string;
	/** Their avatar's address: Discord's default avatars, or the bot's own. */
	readonly avatar: string;
	readonly isBot?: boolean;
	readonly status?: "online" | "idle" | "dnd" | "offline";
	/** What shows under their name in the member list. */
	readonly activity?: string;
}

export const REPAINT: Member = {
	name: "Repaint",
	avatar: "/branding/repaint.png",
	isBot: true,
	status: "online",
	activity: "Watching Paint Club"
};
export const MIRA: Member = {
	name: "mira",
	color: "#a5adf8",
	avatar: defaultAvatar(0),
	status: "idle"
};
export const TOAST: Member = {
	name: "toast",
	color: "#f5c264",
	avatar: defaultAvatar(3),
	status: "idle"
};
export const JUNO: Member = {
	name: "juno",
	color: "#57f287",
	avatar: defaultAvatar(2),
	status: "online"
};

/** A status dot's colour. */
const STATUS: Record<NonNullable<Member["status"]>, string> = {
	online: "bg-[color:var(--dc-green)]",
	idle: "bg-[color:var(--dc-yellow)]",
	dnd: "bg-[color:var(--dc-red)]",
	offline: "bg-[#80848e]"
};

/**
 * A member's round avatar in the client's chrome, with their status dot when given one.
 */
export function Avatar({
	member,
	size = 40,
	ring = "var(--dc-chat)",
	hasStatus = false
}: {
	readonly member: Member;
	readonly size?: number;
	/** The colour behind the status dot, so it cuts into the avatar like Discord's. */
	readonly ring?: string;
	readonly hasStatus?: boolean;
}) {
	return (
		<span className="relative block shrink-0" style={{ width: size, height: size }}>
			<img
				src={member.avatar}
				alt=""
				width={size}
				height={size}
				className={cn("size-full rounded-full", member.isBot && "bg-[#5865f2] p-[14%]")}
			/>
			{hasStatus && member.status && (
				<span
					className={cn(
						"absolute -right-0.5 -bottom-0.5 rounded-full",
						STATUS[member.status]
					)}
					style={{
						width: size * 0.4,
						height: size * 0.4,
						boxShadow: `0 0 0 ${size * 0.09}px ${ring}`
					}}
				/>
			)}
		</span>
	);
}

/**
 * A run of messages, as Discord lays them out: Skyra's message list.
 */
export function Messages({ children }: { readonly children: ReactNode }) {
	return (
		<DiscordMessages ref={applyDiscordTheme} className="discord-messages">
			{children}
		</DiscordMessages>
	);
}

/**
 * One message: Skyra's, with the member's name colour, avatar and app tag.
 */
export function Message({
	member,
	time,
	children,
	className,
	style
}: {
	readonly member: Member;
	readonly time: string;
	readonly children: ReactNode;
	readonly className?: string;
	readonly style?: CSSProperties;
}) {
	return (
		<DiscordMessage
			ref={applyDiscordTheme}
			className={className}
			style={style}
			author={member.name}
			avatar={member.avatar}
			bot={member.isBot ?? false}
			roleColor={member.color}
			timestamp={time}
		>
			{children}
		</DiscordMessage>
	);
}

/**
 * A mention inside a message. Pass the name without the @.
 */
export function Mention({ children }: { readonly children: ReactNode }) {
	return <DiscordMention ref={applyDiscordTheme}>{children}</DiscordMention>;
}

/**
 * A link inside a message, in Discord's link colour.
 */
export function Link({ children }: { readonly children: ReactNode }) {
	return <span style={{ color: "#00a8fc" }}>{children}</span>;
}

/*
 * Repaint's default messages are components v2 cards, which Skyra doesn't draw, so these draw them
 * the way Discord does (as the transcript viewer also does): a container with an accent edge,
 * Markdown text, dividers, buttons and a select menu.
 */

/**
 * A card, with its accent colour down the left edge.
 */
export function Card({
	accent,
	children
}: {
	readonly accent?: string;
	readonly children: ReactNode;
}) {
	return (
		<div
			className="mt-1 flex max-w-[560px] flex-col gap-2 rounded-[8px] border border-white/[0.06] bg-[#2b2d31] p-4 text-[15px] leading-[1.375rem] text-[#dbdee1]"
			style={accent ? { borderLeft: `4px solid ${accent}` } : undefined}
		>
			{children}
		</div>
	);
}

/** Markdown's headings, as Discord sizes them. */
export function H1({ children }: { readonly children: ReactNode }) {
	return (
		<span className="block text-[24px] leading-[1.25] font-bold text-[#f2f3f5]">
			{children}
		</span>
	);
}

export function H2({ children }: { readonly children: ReactNode }) {
	return (
		<span className="block text-[20px] leading-[1.25] font-bold text-[#f2f3f5]">
			{children}
		</span>
	);
}

export function H3({ children }: { readonly children: ReactNode }) {
	return (
		<span className="block text-[16px] leading-[1.25] font-bold text-[#f2f3f5]">
			{children}
		</span>
	);
}

/** Markdown's `-#` small grey line. */
export function Sub({ children }: { readonly children: ReactNode }) {
	return <span className="block text-[12px] leading-[1.3] text-[#949ba4]">{children}</span>;
}

/** Markdown's `>>>` block quote. */
export function Quote({ children }: { readonly children: ReactNode }) {
	return <div className="border-l-4 border-[#4e5058] pl-3">{children}</div>;
}

/** Inline code. */
export function Code({ children }: { readonly children: ReactNode }) {
	return (
		<code className="rounded-[4px] bg-[#1e1f22] px-1 py-px font-mono text-[0.85em]">
			{children}
		</code>
	);
}

/** A `<t:…>` timestamp, as Discord renders it. */
export function Time({ children }: { readonly children: ReactNode }) {
	return <span className="rounded-[3px] bg-white/[0.06] px-0.5">{children}</span>;
}

/** A channel mention. Pass the name without the #. */
export function Channel({ children }: { readonly children: ReactNode }) {
	return (
		<span className="rounded-[3px] bg-[#5865f2]/30 px-0.5 font-medium text-[#c9cdfb]">
			#{children}
		</span>
	);
}

/** A divider between a card's sections. */
export function Divider() {
	return <hr className="my-1 border-0 border-t border-white/[0.08]" />;
}

/** The colours of Discord's button styles. */
const BUTTON = { success: "bg-[#248046]", danger: "bg-[#da373c]", secondary: "bg-[#4e5058]" };

/**
 * A row of buttons in a card.
 */
export function Buttons({
	buttons
}: {
	readonly buttons: readonly (readonly [string, keyof typeof BUTTON])[];
}) {
	return (
		<div className="flex flex-wrap gap-2">
			{buttons.map(([label, style]) => (
				<span
					key={label}
					className={cn(
						"inline-flex h-8 items-center rounded-[8px] px-4 text-[14px] font-medium text-white",
						BUTTON[style]
					)}
				>
					{label}
				</span>
			))}
		</div>
	);
}

/**
 * A select menu in a card, showing its placeholder.
 */
export function Select({ placeholder }: { readonly placeholder: string }) {
	return (
		<div className="flex h-10 items-center justify-between rounded-[8px] border border-[#1e1f22] bg-[#1e1f22] px-3 text-[15px] text-[#949ba4]">
			{placeholder}
			<ChevronDown className="size-5" />
		</div>
	);
}
