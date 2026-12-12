import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { cn } from "@/lib/Utils";
import {
	Buttons,
	Card,
	Channel,
	Client,
	Code,
	defaultAvatar,
	Divider,
	H1,
	H2,
	H3,
	Link,
	Mention,
	Message,
	MIRA,
	Quote,
	REPAINT,
	Select,
	Sub,
	Time,
	TOAST,
	type Member
} from "./Discord";

/**
 * One feature: what it does, and a Discord moment showing it.
 */
interface Feature {
	readonly title: string;
	readonly body: string;
	readonly points: readonly string[];
	readonly scene: ReactNode;
}

const FEATURES: readonly Feature[] = [
	{
		title: "No coat of paint hides a scam.",
		body: "Scammers dress links up in lookalike letters, invisible characters, l33tspeak and s p a c e d words. Repaint strips the disguise and reads what's underneath, so one entry in your word list catches every way of writing it.",
		points: [
			"Lookalike letters from any alphabet",
			"Invisible and spaced-out characters",
			"Each disguise is its own switch"
		],
		scene: <DisguiseScene />
	},
	{
		title: "Reads between the brushstrokes.",
		body: "Nothing on a word list, just people piling onto one member. AI Auto Moderation reads what messages mean and how a channel is going, and hands your mods a case while it's still small.",
		points: [
			"You pick the categories and what each severity does",
			"Unsure calls wait for a person",
			"Off until you turn it on"
		],
		scene: <RoomScene />
	},
	{
		title: "A fresh coat won't hide an old ban.",
		body: "Banned members come back on new accounts. Repaint remembers the names and avatar of everyone you ban, so the same face on a new account is flagged the moment it joins.",
		points: [
			"Matches names, avatars, banners and server tags",
			"Kept as keyed fingerprints, not copies",
			"Opens a case linked to the old ban"
		],
		scene: <ReturnScene />
	},
	{
		title: "Every stroke, on record.",
		body: "Every action lands in your log channels with the message that caused it. Purges become encrypted transcripts whose key lives only in the link, so your mods keep the evidence and Repaint can't read it.",
		points: [
			"Logs carry the message behind each action",
			"Transcript keys never reach Repaint's servers",
			"An audit log of every settings change"
		],
		scene: <TrailScene />
	},
	{
		title: "Your server, your colours.",
		body: "Nearly every message Repaint sends, from a mute DM to a log entry, is a template you can rewrite, with variables for who, how long and why.",
		points: [
			"Your tone, emoji and layout",
			"Variables like {duration} and {reason}",
			"Previewed before you save"
		],
		scene: <VoiceScene />
	}
];

/**
 * What Repaint does, a tin at a time: each row pairs a Discord moment, with Repaint's messages as it
 * sends them by default, with what it shows, swapping sides as it goes.
 */
export function Showcase() {
	return (
		<section id="features" className="mx-auto max-w-[1320px] scroll-mt-16 px-6 py-28">
			<div className="rise max-w-[640px]">
				<h2 className="text-[40px] leading-[1.02] font-extrabold tracking-[-0.045em] text-balance sm:text-[60px]">
					What's in the bucket
				</h2>
				<p className="mt-5 text-[19px] leading-[1.6] text-muted-foreground">
					Five things Repaint does that a plain word filter never could.
				</p>
			</div>
			<div className="mt-20 space-y-32">
				{FEATURES.map((feature, index) => (
					<article
						key={feature.title}
						className="grid items-center gap-10 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] lg:gap-20"
					>
						<div
							aria-hidden="true"
							className={cn(
								"rise overflow-hidden rounded-[12px] lg:h-[600px] shadow-[0_0_0_1px_rgb(255_255_255/0.06),0_30px_80px_rgb(0_0_0/0.55),0_8px_24px_rgb(0_0_0/0.3)]",
								index % 2 === 1 && "lg:order-2"
							)}
						>
							{feature.scene}
						</div>
						<div
							className={cn(
								"rise max-lg:-order-1",
								index % 2 === 1 && "lg:order-1"
							)}
						>
							<h3 className="text-[32px] leading-[1.06] font-extrabold tracking-[-0.04em] text-balance sm:text-[42px]">
								{feature.title}
							</h3>
							<p className="mt-5 text-[17.5px] leading-[1.65] text-muted-foreground">
								{feature.body}
							</p>
							<ul className="mt-7 space-y-3 text-[16.5px]">
								{feature.points.map(point => (
									<li key={point} className="flex gap-3">
										<span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-primary text-white">
											<Check
												aria-hidden="true"
												className="size-3.5"
												strokeWidth={3}
											/>
										</span>
										{point}
									</li>
								))}
							</ul>
						</div>
					</article>
				))}
			</div>
		</section>
	);
}

/** Someone's ID, as logs show it next to their mention. */
const ID = {
	sly: "1093847562918374655",
	repaint: "1100000000000000000",
	vex: "1316022847591030784"
};

const SLY: Member = { name: "sly.fox", avatar: defaultAvatar(1) };

/**
 * A disguised scam caught by automod: the deletion and the mute, as Repaint logs them by default
 * (logging.message_delete and logging.mute_done).
 */
function DisguiseScene() {
	return (
		<Client isCompact active="mod-logs" topic="what Repaint did, and why">
			<Message member={REPAINT} time="Today at 4:12 PM">
				<Card accent="#ed4245">
					<p>
						<H3>Message Deleted</H3>
						<Sub>
							Message ID: 1316019284756201472 •{" "}
							<Time>December 12, 2026 4:12 PM</Time>
						</Sub>
						<b>Author:</b> <Mention>{SLY.name}</Mention> (<Code>{ID.sly}</Code>)
						<br />
						<b>Channel:</b> <Channel>general</Channel>
					</p>
					<Divider />
					<Quote>
						ｆｒｅｅ n1tr0 g i f t ➜ <Link>dіѕсоrd‑gіft.example</Link>
					</Quote>
				</Card>
			</Message>
			<Message member={REPAINT} time="Today at 4:12 PM">
				<Card accent="#ef975c">
					<p>
						<H3>Mute - ID #128</H3>
						<Sub>
							<Time>December 12, 2026 4:12 PM</Time>
						</Sub>
						<b>Executor:</b> <Mention>Repaint</Mention> (<Code>{ID.repaint}</Code>
						)
						<br />
						<b>Target:</b> <Mention>{SLY.name}</Mention> (<Code>{ID.sly}</Code>)
						<br />
						<b>Reason:</b> Scam links
						<br />
						<b>Expiration:</b> <Time>December 13, 2026 4:12 PM</Time> (
						<Time>in a day</Time>)
					</p>
				</Card>
			</Message>
		</Client>
	);
}

/**
 * The alert AI Auto Moderation posts for a pile-on, as it looks by default (detection.alert_open).
 */
function RoomScene() {
	return (
		<Client isCompact active="mod-alerts" topic="cases waiting for a mod">
			<Message member={REPAINT} time="Today at 4:17 PM">
				<Card accent="#ed4245">
					<p>
						<H1>Flagged: Harassment</H1>
						<Sub>
							Case <Code>1316020113902481408</Code>
						</Sub>
						<b>Target:</b> <Mention>mo</Mention> (<Code>1097745013377249371</Code>
						)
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
						<b>Signals:</b> Harassment (91% confident), Channel turning hostile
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
							["False Positive", "secondary"]
						]}
					/>
					<Select placeholder="More actions" />
				</Card>
			</Message>
		</Client>
	);
}

/**
 * A banned member's new account: the join log, then the alert linking it to the old account
 * (logging.member_join and detection.alert_open).
 */
function ReturnScene() {
	return (
		<Client isCompact active="mod-alerts" topic="cases waiting for a mod">
			<Message member={REPAINT} time="Today at 5:40 PM">
				<Card accent="#57f287">
					<p>
						<H3>Member Joined</H3>
						<b>Member:</b> <Mention>v3x.returns</Mention>
						<br />
						<b>Account Created:</b> <Time>December 12, 2026 5:31 PM</Time> (
						<Time>9 minutes ago</Time>)
						<Sub>
							User ID: {ID.vex} • <Time>December 12, 2026 5:40 PM</Time>
						</Sub>
					</p>
				</Card>
			</Message>
			<Message member={REPAINT} time="Today at 5:40 PM">
				<Card accent="#ed4245">
					<p>
						<H1>Flagged: Ban Evasion</H1>
						<Sub>
							Case <Code>1316041190384517120</Code>
						</Sub>
						<b>Target:</b> <Mention>v3x.returns</Mention> (<Code>{ID.vex}</Code>)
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
		</Client>
	);
}

/**
 * A purge: the reply in the channel, and its log with the transcript (purge.done and
 * logging.message_bulk_delete).
 */
function TrailScene() {
	return (
		<Client isCompact active="mod-logs" topic="what Repaint did, and why">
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
			<Message member={TOAST} time="Today at 6:22 PM">
				only we can open that transcript right?
			</Message>
			<Message member={MIRA} time="Today at 6:22 PM">
				yep, the key's in the link, Repaint can't read it
			</Message>
		</Client>
	);
}

/**
 * The mute DM as Repaint sends it by default (mute.user_notify), and the same DM after a server
 * rewrote it.
 */
function VoiceScene() {
	return (
		<Client isCompact isDirect active="Repaint">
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
			<Message member={REPAINT} time="Today at 7:05 PM">
				<Card accent="#a5adf8">
					<p>
						<H3>Taking a breather 🎨</H3>
						hey toast, you're muted in Paint Club for 1 hour. take a break and
						come back fresh, the canvas isn't going anywhere.
					</p>
				</Card>
			</Message>
		</Client>
	);
}
