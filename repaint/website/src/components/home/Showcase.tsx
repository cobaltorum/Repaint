import type { CSSProperties, ReactNode } from "react";
import { Link as PageLink } from "@tanstack/react-router";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/Utils";
import {
	Avatar,
	Buttons,
	Card,
	Channel,
	Code,
	defaultAvatar,
	Divider,
	H1,
	H2,
	H3,
	JUNO,
	Link,
	Mention,
	Message,
	Messages,
	MIRA,
	REPAINT,
	Select,
	Sub,
	Time,
	TOAST,
	type Member
} from "./Discord";

/**
 * One thing Repaint does: what it is, its guide, and a picture of it happening.
 */
interface Feature {
	readonly title: string;
	readonly body: readonly string[];
	readonly guide: readonly [label: string, slug: string];
	readonly picture: ReactNode;
	/** The picture's two paints: the ground, and the stroke across its corner. */
	readonly paint: readonly [ground: string, stroke: string];
}

const FEATURES: readonly Feature[] = [
	{
		title: "Reads disguised words",
		body: [
			"Add a word to your list once and Repaint finds it in leetspeak, letters borrowed from other alphabets, or with spaces in between."
		],
		guide: ["Set up a word list", "guides/block-scams-and-spam"],
		picture: <DisguisesPicture />,
		paint: ["var(--primary)", "var(--deep)"]
	},
	{
		title: "Notices when people gang up",
		body: [
			"Harassment often uses no banned words at all. AI Auto Moderation reads the conversation and opens a case, then your mods decide what to do with it.",
			"And don't worry, we don't use your data to train AI models."
		],
		guide: ["See how cases work", "ai/overview"],
		picture: <HarassmentPicture />,
		paint: ["var(--deep)", "var(--primary)"]
	},
	{
		title: "Recognizes banned members",
		body: [
			"People come back on new accounts. Repaint compares whoever joins with the people you've banned, by name, picture and other parts of their profile."
		],
		guide: ["See what it compares", "ai/risk-analysis"],
		picture: <ReturnPicture />,
		paint: ["var(--primary)", "var(--deep)"]
	},
	{
		title: "Keeps a copy of what you delete",
		body: [
			"Clear out a channel and your mods can still check what was said. The messages are saved as an encrypted transcript, which only people with the link can open."
		],
		guide: ["Set up logging", "server/logging"],
		picture: <TranscriptPicture />,
		paint: ["var(--deep)", "var(--primary)"]
	},
	{
		title: "Talks the way you want",
		body: [
			"Nearly every message Repaint sends can be edited in the dashboard, from the DM a muted member gets to the entries in your logs."
		],
		guide: ["Edit a message", "messages/responses"],
		picture: <WordingPicture />,
		paint: ["var(--primary)", "var(--deep)"]
	},
	{
		title: "Runs commands you build",
		body: [
			"Put together your own slash commands in the dashboard, without writing code. A command can have up to 100 steps that ask questions with buttons and forms, check conditions, repeat, remember points, or punish someone.",
			"That's enough for applications, votes and leaderboards, or a whole game like this one."
		],
		guide: ["Build your first command", "custom-commands/first-command"],
		picture: <CommandPicture />,
		paint: ["var(--deep)", "var(--primary)"]
	}
];

/**
 * What Repaint does, one row each: plain words on one side, and a picture of it happening on the
 * other, swapping sides as it goes.
 */
export function Showcase() {
	return (
		<section
			id="features"
			className="mx-auto max-w-[1320px] scroll-mt-16 space-y-16 px-6 pt-12 pb-16 lg:space-y-12"
		>
			{FEATURES.map(({ title, body, guide: [label, slug], picture, paint }, index) => (
				<article
					key={title}
					// The first is on screen as the page loads, so it follows the hero.
					style={index === 0 ? at(450) : undefined}
					className={cn(
						"fade grid gap-7 lg:gap-12",
						index % 2 === 0
							? "lg:grid-cols-[minmax(0,5fr)_minmax(0,8fr)]"
							: "lg:grid-cols-[minmax(0,8fr)_minmax(0,5fr)]"
					)}
				>
					<div
						className={cn(
							"flex flex-col items-start justify-center",
							index % 2 === 1 && "lg:order-2"
						)}
					>
						<h2 className="text-[28px] leading-[1.15] font-bold tracking-[-0.03em] text-balance sm:text-[34px]">
							{title}
						</h2>
						{body.map(paragraph => (
							<p
								key={paragraph}
								className="mt-4 text-[18px] leading-[1.6] text-muted-foreground"
							>
								{paragraph}
							</p>
						))}
						<Button asChild variant="secondary" className="mt-7">
							<PageLink to="/docs/$" params={{ _splat: slug }}>
								{label}
							</PageLink>
						</Button>
					</div>
					<div
						className="scene painted flex flex-col justify-center gap-3 rounded-[16px] p-4 sm:p-8 lg:min-h-[480px]"
						style={
							{
								"--ground": paint[0],
								"--stroke": paint[1]
							} as CSSProperties
						}
					>
						{picture}
					</div>
				</article>
			))}
		</section>
	);
}

/** Someone's ID, as Repaint's messages show it next to their mention. */
const VEX_ID = "1316022847591030784";

const ROOK: Member = { name: "rook", avatar: defaultAvatar(1) };

/** When a message comes in, counted from when its picture starts playing. */
const at = (ms: number) => ({ "--at": `${ms}ms` }) as CSSProperties;

/**
 * A piece of a Discord channel, with a few messages in it. Give it `beat` if it comes in later.
 */
function Chat({ beat, children }: { readonly beat?: number; readonly children: ReactNode }) {
	return (
		<div
			className={cn(
				"discord w-full max-w-[680px] self-center overflow-hidden rounded-[12px] bg-[color:var(--dc-chat)] py-3 shadow-[0_12px_32px_rgb(0_0_0/0.3)] [&_discord-message]:max-sm:pr-4",
				beat !== undefined && "beat"
			)}
			style={beat === undefined ? undefined : at(beat)}
		>
			<Messages>{children}</Messages>
		</div>
	);
}

/** Ways people write "free nitro", and what each one is called. */
const DISGUISES: readonly (readonly [member: string, text: string, disguise: string])[] = [
	["sly.fox", "fr33 n1tr0", "Leetspeak"],
	["giftbot", "frее nіtrо", "Cyrillic letters"],
	["n.o.v.a", "f r e e   n i t r o", "Spaced out"],
	["juno2", "f.r.e.e n.i.t.r.o", "Dots"]
];

/**
 * Four disguises of one phrase, and what Repaint makes of them.
 */
function DisguisesPicture() {
	return (
		<>
			{DISGUISES.map(([member, text, disguise], index) => (
				<div
					key={member}
					className={cn(
						"discord flex w-full max-w-[540px] items-center gap-4 rounded-[12px] bg-[color:var(--dc-chat)] px-4 py-3 shadow-[0_8px_20px_rgb(0_0_0/0.25)]",
						index % 2 === 1 && "self-end",
						index > 0 && "beat"
					)}
					style={at(index * 400)}
				>
					<Avatar member={{ name: member, avatar: defaultAvatar(index + 1) }} />
					<span className="min-w-0 flex-1">
						<span className="block text-[14px] font-semibold text-[color:var(--dc-header)]">
							{member}
						</span>
						<span
							className="strike block text-[17px] whitespace-pre-wrap"
							style={at(2300 + index * 120)}
						>
							{text}
						</span>
					</span>
					<span className="shrink-0 text-[13px] text-[color:var(--dc-muted)] sm:text-[14px]">
						{disguise}
					</span>
				</div>
			))}
			<p
				style={at(1900)}
				className="beat mt-3 flex items-center gap-3 self-center rounded-[12px] bg-white px-5 py-3.5 text-[17px] font-semibold text-[#15191e] shadow-[0_8px_20px_rgb(0_0_0/0.25)]"
			>
				<Avatar member={REPAINT} size={30} />
				All four say “free nitro”. Deleted.
			</p>
		</>
	);
}

/**
 * A pile-on, and the case AI Auto Moderation opens for it, as it looks by default
 * (detection.alert_open).
 */
function HarassmentPicture() {
	return (
		<>
			<Chat>
				<Message member={ROOK} time="Today at 4:15 PM">
					oh great, mo's back
				</Message>
				<Message member={JUNO} time="Today at 4:16 PM" className="beat" style={at(600)}>
					just ignore mo lol, everyone else does
				</Message>
			</Chat>
			<Chat beat={1500}>
				<Message member={REPAINT} time="Today at 4:17 PM">
					<Card accent="#ed4245">
						<p>
							<H1>Flagged: Harassment</H1>
							<Sub>
								Case <Code>42</Code>
							</Sub>
							<b>Target:</b> <Mention>rook</Mention> (
							<Code>1097745013377249371</Code>)
						</p>
						<p>
							<b>Flagged messages</b>
							<br />
							<Link>Jump to message</Link> in <Channel>art-share</Channel>
						</p>
						<Divider />
						<p>
							<H2>Status</H2>
							Waiting for review, score 86
							<br />
							<b>Signals:</b> Harassment (91% confident), Channel turning
							hostile
							<br />
							<b>Actions</b>
							<br />
							Delete messages: waiting for review
							<Sub>
								Opened <Time>a minute ago</Time>, updated{" "}
								<Time>a minute ago</Time>
							</Sub>
						</p>
						<Divider />
						<Buttons
							buttons={[
								["Confirm", "success"],
								["Confirm and Delete Only", "danger"],
								["False Positive", "secondary"]
							]}
						/>
						<Select placeholder="More actions" />
					</Card>
				</Message>
			</Chat>
		</>
	);
}

/**
 * A banned member and their new account, side by side, and the case that links them
 * (detection.alert_open).
 */
function ReturnPicture() {
	return (
		<>
			<div className="grid w-full max-w-[680px] grid-cols-2 gap-3 self-center">
				{[
					["vex", "Banned last week"],
					["v3x.returns", "Joined just now"]
				].map(([name = "", note], index) => (
					<div
						key={name}
						className={cn(
							"discord flex flex-col items-center gap-3 rounded-[12px] bg-[color:var(--dc-chat)] px-3 py-5 text-center shadow-[0_8px_20px_rgb(0_0_0/0.25)]",
							index === 1 && "beat"
						)}
						style={at(600)}
					>
						<Avatar member={{ name, avatar: defaultAvatar(4) }} size={64} />
						<span>
							<span className="block text-[17px] font-semibold text-[color:var(--dc-header)]">
								{name}
							</span>
							<span className="block text-[14px] text-[color:var(--dc-muted)]">
								{note}
							</span>
						</span>
					</div>
				))}
			</div>
			<Chat beat={1300}>
				<Message member={REPAINT} time="Today at 5:40 PM">
					<Card accent="#ed4245">
						<p>
							<H1>Flagged: Ban Evasion</H1>
							<Sub>
								Case <Code>57</Code>
							</Sub>
							<b>Target:</b> <Mention>v3x.returns</Mention> (
							<Code>{VEX_ID}</Code>)
						</p>
						<Divider />
						<p>
							<H2>Status</H2>
							Waiting for review, score 80
							<br />
							<b>Signals:</b> Linked to a banned account
							<Sub>
								Opened <Time>just now</Time>, updated <Time>just now</Time>
							</Sub>
						</p>
						<Divider />
						<Buttons
							buttons={[
								["Confirm", "success"],
								["False Positive", "secondary"]
							]}
						/>
					</Card>
				</Message>
			</Chat>
		</>
	);
}

/**
 * A purge's log with its transcript (logging.message_bulk_delete), and the mods talking about it.
 */
function TranscriptPicture() {
	return (
		<Chat>
			<Message member={REPAINT} time="Today at 6:20 PM">
				<Card accent="#ed4245">
					<p>
						<H3>Messages Deleted</H3>
						<b>Channel:</b> <Channel>general</Channel>
						<br />
						<b>Messages:</b> 40
						<br />
						<b>Transcript:</b> <Link>View deleted messages</Link>
						<Sub>
							Channel ID: 1092288416034529290 •{" "}
							<Time>December 12, 2026 6:20 PM</Time>
						</Sub>
					</p>
				</Card>
			</Message>
			<Message member={TOAST} time="Today at 6:22 PM" className="beat" style={at(700)}>
				wait what did they even say
			</Message>
			<Message member={MIRA} time="Today at 6:22 PM" className="beat" style={at(1500)}>
				it's all in the transcript, open the link
			</Message>
		</Chat>
	);
}

/**
 * The mute DM as Repaint sends it by default (mute.user_notify), and after a server rewrote it.
 */
function WordingPicture() {
	return (
		<>
			<Chat>
				<Message member={REPAINT} time="Yesterday at 2:10 PM">
					<Card accent="#ef975c">
						<div className="flex items-start gap-4">
							<p className="flex-1">
								<Sub>Paint Club</Sub>
								<H3>You've been muted</H3>
							</p>
							<span className="grid size-[60px] place-items-center rounded-[8px] bg-[#5865f2] text-[18px] font-bold text-white">
								PC
							</span>
						</div>
						<Divider />
						<p>
							<b>Reason:</b> Spamming in #general
							<br />
							<b>Expiration:</b> <Time>December 11, 2026 3:10 PM</Time> (
							<Time>an hour ago</Time>)
							<Sub>
								Infraction ID: 121 • <Time>December 11, 2026 2:10 PM</Time>
							</Sub>
						</p>
					</Card>
				</Message>
			</Chat>
			<Chat beat={900}>
				<Message member={REPAINT} time="Today at 7:05 PM">
					<Card accent="#a5adf8">
						<p>
							<H3>Taking a breather 🎨</H3>
							hey toast, you're muted in Paint Club for 1 hour. take a break
							and come back fresh, the canvas isn't going anywhere.
						</p>
					</Card>
				</Message>
			</Chat>
		</>
	);
}

/** The steps that make the game, named as in the editor. Those inside the loop are indented. */
const GAME_STEPS: readonly (readonly [step: string, does: string, isNested?: boolean])[] = [
	["Set variable", "Start with an empty board"],
	["Repeat", "Until someone wins"],
	["Prompt", "Show nine buttons and wait for a press", true],
	["Set variable", "Mark the square and switch turns", true],
	["Reply", "Say who won"]
];

/** The game's moves in order: which square, counted from the top left, and who takes it. */
const MOVES: readonly (readonly [square: number, mark: "X" | "O"])[] = [
	[4, "X"],
	[1, "O"],
	[0, "X"],
	[2, "O"],
	[8, "X"]
];

/**
 * A custom command's steps, and the tic-tac-toe game they make, played move by move.
 */
function CommandPicture() {
	return (
		<>
			<ol className="w-full max-w-[680px] self-center rounded-[12px] bg-card p-3 shadow-[0_12px_32px_rgb(0_0_0/0.3)]">
				{GAME_STEPS.map(([step, does, isNested], index) => (
					<li
						key={index}
						className={cn(
							"flex flex-wrap items-baseline gap-x-3 px-3 py-1.5",
							isNested && "ml-5 border-l-2 border-primary"
						)}
					>
						<span className="text-[16px] font-semibold">{step}</span>
						<span className="text-[15px] text-muted-foreground">{does}</span>
					</li>
				))}
			</ol>
			<Chat beat={600}>
				<Message member={REPAINT} time="Today at 8:30 PM">
					<Mention>juno</Mention> against <Mention>toast</Mention>
					<span
						role="img"
						aria-label="A tic-tac-toe board that juno wins"
						className="mt-2 mb-2 grid w-fit grid-cols-3 gap-2"
					>
						{Array.from({ length: 9 }, (_, square) => {
							const move = MOVES.findIndex(([taken]) => taken === square);
							const mark = MOVES[move]?.[1];

							return (
								<span
									key={square}
									className="relative h-10 w-14 rounded-[8px] sm:w-16 bg-[#4e5058]"
								>
									{mark && (
										<span
											className={cn(
												"beat absolute inset-0 grid place-items-center rounded-[8px] text-[18px] font-bold text-white",
												mark === "X"
													? "bg-[#5865f2]"
													: "bg-[#da373c]"
											)}
											style={at(1300 + move * 500)}
										>
											{mark}
										</span>
									)}
								</span>
							);
						})}
					</span>
				</Message>
				<Message
					member={REPAINT}
					time="Today at 8:31 PM"
					className="beat"
					style={at(4100)}
				>
					<Mention>juno</Mention> wins!
				</Message>
			</Chat>
		</>
	);
}
