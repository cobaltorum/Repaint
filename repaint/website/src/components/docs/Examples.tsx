import type { ReactNode } from "react";
import { Hash } from "lucide-react";
import {
	Avatar,
	Buttons,
	Card,
	Code,
	Divider,
	H1,
	H2,
	H3,
	JUNO,
	Mention,
	Message,
	Messages,
	MIRA,
	REPAINT,
	Select,
	Sub,
	TOAST,
	defaultAvatar,
	type Member
} from "@/components/home/Discord";

/*
 * Discord moments for the guides, drawn with the home page's Discord. Repaint's messages here are
 * its defaults, from the bot's response definitions.
 */

/** The people in the examples. Their IDs show where Repaint writes one. */
const PEOPLE: Readonly<Record<string, Member & { readonly id: string }>> = {
	mira: { ...MIRA, id: "1089265413207711744" },
	toast: { ...TOAST, id: "1091773300568391680" },
	juno: { ...JUNO, id: "1094512087336271872" },
	"sly.fox": { name: "sly.fox", avatar: defaultAvatar(1), id: "1093847562918374655" },
	Repaint: { ...REPAINT, id: "1100000000000000000" }
};

/** The edge colour each kind of default message has. */
const ACCENTS = {
	red: "#ed4245",
	orange: "#e67e22",
	mute: "#ef975c",
	yellow: "#fee75c",
	green: "#57f287",
	blue: "#3498db"
};

/**
 * A Discord channel, or a DM from Repaint, with a short conversation in it.
 */
export function Chat({
	channel,
	children
}: {
	/** The channel's name, or nothing for a DM from Repaint. */
	readonly channel?: string;
	readonly children: ReactNode;
}) {
	return (
		<figure
			aria-label={channel ? `Example in #${channel}` : "Example DM from Repaint"}
			className="discord my-8 overflow-hidden rounded-[14px] border bg-[color:var(--dc-chat)]"
		>
			<figcaption className="flex h-12 items-center gap-2 border-b border-black/25 px-4 text-[16px] font-semibold text-[color:var(--dc-header)]">
				{channel ? (
					<>
						<Hash aria-hidden="true" className="size-5 text-[#80848e]" />
						{channel}
					</>
				) : (
					<>
						<Avatar member={REPAINT} size={24} />
						Repaint
					</>
				)}
			</figcaption>
			<div className="overflow-x-auto py-3 [&_discord-message]:max-sm:pr-4">
				<Messages>{children}</Messages>
			</div>
		</figure>
	);
}

/**
 * A member saying something.
 */
export function Says({
	who,
	time = "Today at 4:12 PM",
	children
}: {
	readonly who: string;
	readonly time?: string;
	readonly children: ReactNode;
}) {
	return (
		<Message member={PEOPLE[who] ?? MIRA} time={time}>
			{children}
		</Message>
	);
}

/**
 * Repaint saying something in a card, as most of its default messages look.
 */
export function Repaint({
	color,
	title,
	time = "Today at 4:12 PM",
	children
}: {
	readonly color?: keyof typeof ACCENTS;
	readonly title?: string;
	readonly time?: string;
	readonly children: ReactNode;
}) {
	return (
		<Message member={REPAINT} time={time}>
			<Card accent={color && ACCENTS[color]}>
				<div className="[&_hr]:my-2.5 [&_p+p]:mt-1">
					{title && <H3>{title}</H3>}
					{children}
				</div>
			</Card>
		</Message>
	);
}

/**
 * Someone's mention and ID, the way Repaint's default messages write them.
 */
export function Person({ who }: { readonly who: string }) {
	return (
		<>
			<Mention>{who}</Mention> (<Code>{PEOPLE[who]?.id ?? "1093847562918374655"}</Code>)
		</>
	);
}

/** What each punishment's reply says: its title, colour, and how it writes the end. */
const PUNISHMENTS = {
	Warned: { color: "yellow", end: "Expires" },
	Muted: { color: "mute", end: "Ends" },
	Banned: { color: "red", end: "Expires" }
} as const;

/**
 * The reply a punishment command gets (warn.done, mute.done and ban.done).
 */
export function Punished({
	action,
	who,
	id,
	reason,
	ends,
	evidence,
	time
}: {
	readonly action: keyof typeof PUNISHMENTS;
	readonly who: string;
	readonly id: string;
	readonly reason: string;
	readonly ends?: string;
	readonly evidence?: string;
	readonly time?: string;
}) {
	const { color, end } = PUNISHMENTS[action];

	return (
		<Repaint color={color} title={`${action} @${who}`} time={time}>
			<Sub>
				<Person who={who} /> • Infraction <Code>#{id}</Code>
			</Sub>
			<Divider />
			<b>Reason:</b> {reason}
			{ends && (
				<>
					<br />
					<b>{end}:</b> {ends}
				</>
			)}
			{evidence && (
				<>
					<br />
					<b>Evidence:</b> {evidence}
				</>
			)}
		</Repaint>
	);
}

/**
 * The reply when an argument is missing, with how to use the command.
 */
export function MissingArgument({
	usage,
	help,
	children
}: {
	readonly usage: string;
	readonly help: string;
	readonly children: ReactNode;
}) {
	return (
		<Repaint color="red">
			<b>Missing Argument</b>
			<br />
			{children}
			<Divider />
			<b>Usage</b>
			<code className="my-1 block overflow-x-auto rounded-[4px] bg-[#1e1f22] p-2 font-mono text-[13px] whitespace-pre">
				{usage}
			</code>
			<Sub>
				{"<> = required, [] = optional"} • <Code>{help}</Code> for more
			</Sub>
		</Repaint>
	);
}

/**
 * A ban request waiting for a reviewer (ban_request.review).
 */
export function BanRequest({
	who,
	by,
	reason,
	duration
}: {
	readonly who: string;
	readonly by: string;
	readonly reason: string;
	readonly duration: string;
}) {
	return (
		<Repaint color="blue">
			<H1>New Ban Request</H1>
			<Sub>
				ID: <Code>14</Code>
			</Sub>
			<b>Target:</b> <Person who={who} />
			<br />
			<b>Requested By:</b> <Person who={by} />
			<br />
			<b>Duration:</b> {duration}
			<br />
			<b>Reason:</b> {reason}
			<Divider />
			<H2>Status</H2>
			Awaiting review. Requested a minute ago.
			<div className="mt-3">
				<Buttons
					buttons={[
						["Accept", "success"],
						["Deny", "danger"],
						["Disregard", "secondary"],
						["User Info", "secondary"]
					]}
				/>
			</div>
		</Repaint>
	);
}

/**
 * A reported message waiting for a reviewer (message_report.review).
 */
export function MessageReport({
	who,
	by,
	reason,
	children
}: {
	readonly who: string;
	readonly by: string;
	readonly reason: string;
	readonly children: ReactNode;
}) {
	return (
		<Repaint color="blue">
			<H1>New Message Report</H1>
			<Sub>
				ID: <Code>31</Code>
			</Sub>
			<b>Reason:</b> {reason}
			<br />
			<b>Reported By:</b> <Mention>{by}</Mention>
			<br />
			<b>Message Author:</b> <Person who={who} />
			<div className="mt-2 border-l-4 border-[#4e5058] pl-3">
				<span className="text-[#00a8fc]">Jump to message</span>
				<br />
				{children}
			</div>
			<Divider />
			<H2>Status</H2>
			Awaiting review.
			<div className="mt-3 flex flex-col gap-2">
				<Buttons
					buttons={[
						["Resolve", "success"],
						["Disregard", "secondary"],
						["User Info", "secondary"],
						["Delete Message", "danger"]
					]}
				/>
				<Select placeholder="More actions" />
			</div>
		</Repaint>
	);
}

/**
 * An AI Auto Moderation case, as its alert looks (detection.alert_open).
 */
export function CaseAlert({
	flow,
	who,
	score,
	signals,
	actions
}: {
	readonly flow: string;
	readonly who: string;
	readonly score: string;
	readonly signals: string;
	readonly actions?: string;
}) {
	return (
		<Repaint color="red">
			<H1>Flagged: {flow}</H1>
			<Sub>
				Case <Code>42</Code>
			</Sub>
			<b>Target:</b> <Person who={who} />
			<Divider />
			<H2>Status</H2>
			Waiting for review, score {score}
			<br />
			<b>Signals:</b> {signals}
			{actions && (
				<>
					<br />
					<b>Actions</b>
					<br />
					{actions}
				</>
			)}
			<div className="mt-3 flex flex-col gap-2">
				<Buttons
					buttons={[
						["Confirm", "success"],
						["Confirm and Delete Only", "danger"],
						["False Positive", "secondary"]
					]}
				/>
				<Select placeholder="More actions" />
			</div>
		</Repaint>
	);
}
