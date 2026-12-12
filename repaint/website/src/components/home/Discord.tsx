import type { CSSProperties, ReactNode } from "react";
import {
	DiscordMention,
	DiscordMessage,
	DiscordMessages,
	DiscordSystemMessage
} from "@skyra/discord-components-react";
import {
	ChevronDown,
	Hash,
	Headphones,
	Megaphone,
	MessageCircle,
	Mic,
	Plus,
	Settings,
	Users
} from "lucide-react";
import { cn } from "@/lib/Utils";
import { applyDiscordTheme } from "./DiscordTheme";

/*
 * Discord, drawn 1:1. Messages, mentions, join notices and embeds are Skyra's Discord components,
 * the same ones the transcript viewer uses; the client around them (server list, channels, member
 * list) is drawn here in Discord's dark theme, inside `.discord` (globals.css).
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
 * Discord's tag beside an app's name, for the member list.
 */
export function AppTag() {
	return (
		<span className="inline-flex h-[15px] items-center rounded-[3px] bg-[#5865f2] px-1 text-[10px] leading-none font-semibold text-white">
			APP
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

/**
 * Discord's note that someone joined: Skyra's system message, with one of Discord's own lines.
 */
export function Joined({
	member,
	time,
	variant = 0
}: {
	readonly member: Member;
	readonly time: string;
	readonly variant?: number;
}) {
	const name = <i>{member.name}</i>;
	const lines = [
		<>{name} just showed up!</>,
		<>{name} hopped into the server.</>,
		<>Welcome, {name}. Say hi!</>,
		<>{name} just landed.</>
	];

	return (
		<DiscordSystemMessage ref={applyDiscordTheme} type="join" timestamp={time}>
			{lines[variant % lines.length]}
		</DiscordSystemMessage>
	);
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

/** One channel in the list: its name, icon, and how many mentions wait in it. */
export interface ChannelEntry {
	readonly name: string;
	readonly icon?: "text" | "rules" | "news";
	readonly mentions?: number;
	readonly isUnread?: boolean;
}

/** The demo server's channels, by category. */
export const CHANNELS: readonly { readonly category: string; readonly channels: ChannelEntry[] }[] =
	[
		{
			category: "Information",
			channels: [
				{ name: "welcome" },
				{ name: "rules", icon: "rules" },
				{ name: "announcements", icon: "news" }
			]
		},
		{
			category: "Community",
			channels: [{ name: "general" }, { name: "art-share" }, { name: "memes" }]
		},
		{
			category: "Staff",
			channels: [{ name: "mod-chat" }, { name: "mod-logs" }]
		}
	];

/**
 * A whole Discord client, open on the demo server: the server list, the channels, a channel's
 * chat, and the member list. Scenes give it what's in the chat, and which channel lights up.
 */
export function Client({
	active,
	topic,
	badges = {},
	members,
	isDirect = false,
	isCompact = false,
	children
}: {
	/** The open channel, or the open DM's member. */
	readonly active: string;
	readonly topic?: string;
	/** Mentions waiting in other channels, by name. */
	readonly badges?: Readonly<Record<string, number>>;
	/** The member list, by group. */
	readonly members?: readonly { readonly group: string; readonly members: readonly Member[] }[];
	/** Whether a DM is open, which swaps the channels for the DM list. */
	readonly isDirect?: boolean;
	/** Whether to show only the channel, without the server list, channels and members. */
	readonly isCompact?: boolean;
	readonly children: ReactNode;
}) {
	return (
		<div
			className={cn(
				"discord grid size-full grid-rows-[minmax(0,1fr)] overflow-hidden bg-[color:var(--dc-chat)]",
				!isCompact && "md:grid-cols-[72px_240px_1fr]",
				!isCompact && members && "xl:grid-cols-[72px_240px_1fr_240px]"
			)}
		>
			{!isCompact && (
				<>
					<ServerRail isDirect={isDirect} />
					<div className="hidden min-w-0 flex-col bg-[color:var(--dc-side)] md:flex">
						{isDirect ? (
							<DirectList active={active} />
						) : (
							<ChannelList active={active} badges={badges} />
						)}
						<UserPanel />
					</div>
				</>
			)}
			<div className="flex min-h-0 min-w-0 flex-col">
				<div className="flex h-12 shrink-0 items-center gap-2 px-4 shadow-[0_1px_0_rgb(4_4_5/0.2),0_1.5px_0_rgb(6_6_7/0.05),0_2px_0_rgb(4_4_5/0.05)]">
					{isDirect ? (
						<>
							<Avatar member={REPAINT} size={24} />
							<span className="text-[16px] font-semibold text-[color:var(--dc-header)]">
								Repaint
							</span>
							<AppTag />
						</>
					) : (
						<>
							<Hash className="size-6 text-[#80848e]" strokeWidth={2} />
							<span className="text-[16px] font-semibold text-[color:var(--dc-header)]">
								{active}
							</span>
							{topic && (
								<>
									<span className="mx-2 hidden h-6 w-px bg-white/[0.06] sm:block" />
									<span className="hidden truncate text-[14px] text-[color:var(--dc-muted)] sm:block">
										{topic}
									</span>
								</>
							)}
						</>
					)}
				</div>
				<div className="flex min-h-0 flex-1 flex-col justify-end overflow-hidden pb-4">
					<Messages>{children}</Messages>
				</div>
				<div className="shrink-0 px-4 pb-6">
					<div className="flex h-11 items-center gap-4 rounded-[8px] bg-[color:var(--dc-input)] px-4 text-[16px] text-[#6d6f78]">
						<span className="grid size-6 place-items-center rounded-full bg-[#b5bac1] text-[color:var(--dc-input)]">
							<Plus className="size-4" strokeWidth={3} />
						</span>
						Message {isDirect ? "@Repaint" : `#${active}`}
					</div>
				</div>
			</div>
			{!isCompact && members && <MemberList groups={members} />}
		</div>
	);
}

/**
 * The server list down the left: the DMs button, the demo server, and a few others.
 */
function ServerRail({ isDirect }: { readonly isDirect: boolean }) {
	const servers = [
		{ label: "PC", color: "#5865f2", isActive: !isDirect },
		{ label: "AJ", color: "#2f855a" },
		{ label: "LF", color: "#b7791f" },
		{ label: "SV", color: "#4e5058" }
	];

	return (
		<div className="hidden flex-col items-center gap-2 bg-[color:var(--dc-rail)] pt-3 md:flex">
			<Pill isActive={isDirect}>
				<span
					className={cn(
						"grid size-12 place-items-center rounded-[16px]",
						isDirect
							? "bg-[#5865f2] text-white"
							: "bg-[color:var(--dc-chat)] text-[color:var(--dc-text)]"
					)}
				>
					<MessageCircle className="size-6" />
				</span>
			</Pill>
			<span className="h-0.5 w-8 rounded-full bg-[color:var(--dc-active)]" />
			{servers.map(server => (
				<Pill key={server.label} isActive={Boolean(server.isActive)}>
					<span
						className={cn(
							"grid size-12 place-items-center text-[16px] font-semibold text-white",
							server.isActive ? "rounded-[16px]" : "rounded-full"
						)}
						style={{ background: server.color }}
					>
						{server.label}
					</span>
				</Pill>
			))}
			<span className="grid size-12 place-items-center rounded-full bg-[color:var(--dc-chat)] text-[color:var(--dc-green)]">
				<Plus className="size-6" />
			</span>
		</div>
	);
}

/**
 * The white pill beside the selected server.
 */
function Pill({
	isActive,
	children
}: {
	readonly isActive: boolean;
	readonly children: ReactNode;
}) {
	return (
		<span className="relative flex w-full justify-center">
			{isActive && (
				<span className="absolute top-1/2 left-0 h-10 w-1 -translate-y-1/2 rounded-r-[4px] bg-white" />
			)}
			{children}
		</span>
	);
}

/**
 * The demo server's name and channels.
 */
function ChannelList({
	active,
	badges
}: {
	readonly active: string;
	readonly badges: Readonly<Record<string, number>>;
}) {
	return (
		<>
			<div className="flex h-12 shrink-0 items-center justify-between px-4 text-[16px] font-semibold text-[color:var(--dc-header)] shadow-[0_1px_0_rgb(4_4_5/0.2),0_1.5px_0_rgb(6_6_7/0.05),0_2px_0_rgb(4_4_5/0.05)]">
				Paint Club
				<ChevronDown className="size-[18px]" />
			</div>
			<div className="flex-1 overflow-hidden px-2 pt-4">
				{CHANNELS.map(group => (
					<div key={group.category} className="mb-4">
						<p className="flex items-center gap-0.5 px-0.5 pb-1 text-[12px] font-semibold tracking-[0.02em] text-[color:var(--dc-muted)] uppercase">
							<ChevronDown className="size-3" strokeWidth={3} />
							{group.category}
						</p>
						{group.channels.map(channel => {
							const mentions = badges[channel.name] ?? 0;
							const isActive = channel.name === active;
							const Icon = channel.icon === "news" ? Megaphone : Hash;
							return (
								<div
									key={channel.name}
									className={cn(
										"mb-0.5 flex h-[34px] items-center gap-1.5 rounded-[4px] px-2 text-[16px] font-medium",
										isActive
											? "bg-[color:var(--dc-active)] text-white"
											: mentions > 0
												? "text-white"
												: "text-[color:var(--dc-muted)]"
									)}
								>
									<Icon className="size-5 shrink-0 text-[#80848e]" />
									<span className="truncate">{channel.name}</span>
									{mentions > 0 && (
										<span className="ml-auto grid h-4 min-w-4 animate-[message-in_300ms_var(--ease-out-quint)_both] place-items-center rounded-full bg-[color:var(--dc-red)] px-1 text-[12px] font-bold text-white">
											{mentions}
										</span>
									)}
								</div>
							);
						})}
					</div>
				))}
			</div>
		</>
	);
}

/**
 * The DM list, with the open conversation selected.
 */
function DirectList({ active }: { readonly active: string }) {
	const conversations: readonly Member[] = [REPAINT, MIRA, JUNO];

	return (
		<>
			<div className="flex h-12 shrink-0 items-center px-2.5 shadow-[0_1px_0_rgb(4_4_5/0.2)]">
				<span className="flex h-7 w-full items-center rounded-[4px] bg-[color:var(--dc-rail)] px-1.5 text-[14px] text-[color:var(--dc-muted)]">
					Find or start a conversation
				</span>
			</div>
			<div className="flex-1 overflow-hidden px-2 pt-2">
				<div className="mb-4 flex h-[42px] items-center gap-3 rounded-[4px] px-2 text-[16px] font-medium text-[color:var(--dc-muted)]">
					<Users className="size-6" />
					Friends
				</div>
				<p className="px-2 pb-1 text-[12px] font-semibold tracking-[0.02em] text-[color:var(--dc-muted)] uppercase">
					Direct messages
				</p>
				{conversations.map(member => (
					<div
						key={member.name}
						className={cn(
							"mb-0.5 flex h-[42px] items-center gap-3 rounded-[4px] px-2 text-[16px] font-medium",
							member.name === active
								? "bg-[color:var(--dc-active)] text-white"
								: "text-[color:var(--dc-muted)]"
						)}
					>
						<Avatar member={member} size={32} ring="var(--dc-side)" hasStatus />
						{member.name}
					</div>
				))}
			</div>
		</>
	);
}

/**
 * The signed-in user at the foot of the channel list: toast, a member of the server.
 */
function UserPanel() {
	return (
		<div className="flex h-[52px] shrink-0 items-center gap-2 bg-[color:var(--dc-panel)] px-2">
			<Avatar member={TOAST} size={32} ring="var(--dc-panel)" hasStatus />
			<div className="min-w-0 flex-1 leading-tight">
				<p className="text-[14px] font-semibold text-[color:var(--dc-header)]">toast</p>
				<p className="text-[12px] text-[color:var(--dc-muted)]">Idle</p>
			</div>
			<Mic className="size-5 text-[#b5bac1]" />
			<Headphones className="size-5 text-[#b5bac1]" />
			<Settings className="size-5 text-[#b5bac1]" />
		</div>
	);
}

/**
 * Who's in the server, by group, like Discord's member list.
 */
function MemberList({
	groups
}: {
	readonly groups: readonly { readonly group: string; readonly members: readonly Member[] }[];
}) {
	return (
		<div className="hidden flex-col overflow-hidden bg-[color:var(--dc-side)] px-2 pt-6 xl:flex">
			{groups.map(group => (
				<div key={group.group} className="mb-5">
					<p className="px-2 pb-1 text-[12px] font-semibold tracking-[0.02em] text-[color:var(--dc-muted)] uppercase">
						{group.group} — {group.members.length}
					</p>
					{group.members.map(member => (
						<div
							key={member.name}
							className="flex h-[42px] items-center gap-3 rounded-[4px] px-2"
						>
							<Avatar
								member={member}
								size={32}
								ring="var(--dc-side)"
								hasStatus
							/>
							<div className="min-w-0 leading-tight">
								<p
									className="flex items-center gap-1 truncate text-[16px] font-medium"
									style={{ color: member.color ?? "#949ba4" }}
								>
									{member.name}
									{member.isBot && <AppTag />}
								</p>
								{member.activity && (
									<p className="truncate text-[12px] text-[color:var(--dc-muted)]">
										{member.activity}
									</p>
								)}
							</div>
						</div>
					))}
				</div>
			))}
		</div>
	);
}
