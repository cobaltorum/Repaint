import { Link, createFileRoute } from "@tanstack/react-router";

import { LegalPage, LegalTable, type LegalSection } from "@/components/legal/Legal";
import { originOf } from "@/lib/Head";
import { Mail } from "@/components/Mail";
import { pageHead, PRIVACY_EMAIL } from "@/lib/Site";

export const Route = createFileRoute("/privacy")({
	head: ({ matches }) =>
		pageHead({
			title: "Repaint | Privacy Policy",
			description:
				"What Repaint collects, why, who it's shared with, how long it's kept, and how to see, correct or delete it.",
			path: "/privacy",
			origin: originOf(matches)
		}),
	component: PrivacyPage
});

/** When this policy last changed. Change it with every edit that changes what it says. */
const UPDATED = "December 22, 2026";

const SECTIONS: readonly LegalSection[] = [
	{
		id: "who",
		title: "Who we are",
		content: (
			<>
				<p>
					Repaint is a moderation bot for Discord, with a web dashboard, a transcript
					viewer, a Plugin API and this website (together, "Repaint"). It's a US
					service: everything runs on servers in the United States. It's run by one
					person, an individual, not by a company. In this policy "we", "us" and
					"our" mean that person, acting as the operator of Repaint.
				</p>
				<p>
					A few friends volunteer by contributing to Repaint's public code and
					answering questions in its support server. They can't access Repaint's
					servers or the data this policy describes.
				</p>
				<p>
					For the personal data described here, we are the{" "}
					<strong>controller</strong>: we decide how Repaint works and what it does
					with data. Our contact for anything in this policy is{" "}
					<Mail to={PRIVACY_EMAIL} />.
				</p>
				<p>
					Repaint isn't made by, affiliated with or endorsed by Discord. Discord's
					own handling of your data is covered by{" "}
					<a href="https://discord.com/privacy" rel="noreferrer">
						Discord's privacy policy
					</a>
					.
				</p>
			</>
		)
	},
	{
		id: "servers",
		title: "How Repaint works with servers",
		content: (
			<>
				<p>
					Repaint only works in Discord servers whose staff have added it. Most of
					the data in this policy is about the people in those servers, and most of
					Repaint's features are off until a server's staff switch them on.
				</p>
				<p>
					That means two parties make decisions. <strong>We</strong> decide what
					Repaint can do, how it stores data and for how long at most.{" "}
					<strong>A server's staff</strong> decide which features to use in their
					server, how they're set up, and every moderation decision made there,
					whether a person makes it or Repaint makes it automatically under the rules
					the staff set.
				</p>
				<p>
					So if you were warned, muted, kicked or banned in a server, that was the
					server's decision, and the server's staff are the people to talk to about
					it. We don't review or reverse servers' moderation decisions. We'll still
					answer any request about the data we hold, as described in{" "}
					<a href="#rights">your rights</a>.
				</p>
				<p>
					Servers that use Repaint should tell their members, for example in their
					rules, that they use a moderation bot and link to this policy.
				</p>
			</>
		)
	},
	{
		id: "collect",
		title: "What we collect, and why",
		content: (
			<>
				<p>
					Repaint gets almost everything from Discord, through Discord's API, as part
					of being in a server. We only keep what a feature needs. The tables below
					list everything Repaint stores, grouped by feature. Where a period depends
					on the server's plan, it's given as "Swatch / Paintbrush". Swatch is the
					free plan. We can also raise a limit for one server, which can make one of
					these periods longer for it. The message cache is never kept longer than 14
					days.
				</p>

				<h3>Discord account details</h3>
				<p>
					Repaint reads members' Discord IDs, usernames, display names, server
					nicknames, avatars, roles and join dates from Discord to show and act on
					them. It doesn't keep a copy of profiles in general. It stores IDs
					alongside the records below, and names or avatars only where a feature
					listed here says so.
				</p>

				<h3>Message cache</h3>
				<LegalTable
					head={["What", "Why", "How long"]}
					rows={[
						[
							"Messages sent in the server: their text, attachments' details, author, channel, replies, and when they were sent, edited or deleted",
							"Logging edits and deletions, keeping evidence, purge transcripts, and context for moderation",
							"7 / 14 days, and less if the server's message storage fills up"
						]
					]}
				/>

				<h3>Moderation records</h3>
				<LegalTable
					head={["What", "Why", "How long"]}
					rows={[
						[
							"Infractions (warnings, mutes, kicks, bans): who, which moderator, the reason, the duration, and attached evidence",
							"The server's moderation history, which its staff use to make fair, consistent decisions",
							"Until the server's staff remove them, or we delete them (see below)"
						],
						[
							"Files given as evidence, where a server turns that on: copies posted in a channel of the server's own on Discord. Repaint keeps a link to the message and the files' IDs, and who turned it on and when",
							"Keeping proof after the original message is gone, for staff who can see that channel",
							"Until the evidence is deleted. The server chooses whether its files go with it; they always do when we erase that evidence for a request"
						],
						[
							"Moderator notes about members",
							"Context staff keep for each other",
							"Until the server's staff remove them"
						],
						[
							"Message reports and ban requests: who made them, about whom, the message, and the reason",
							"Getting reports and requests to the right staff, and recording what was decided",
							"Until the server's staff remove them; open reports can be closed automatically"
						],
						[
							"Quick actions, purges, channel locks and lockdowns",
							"Carrying them out and undoing them on time",
							"Until they end, then kept in the server's history"
						],
						[
							"Daily counts of moderation actions: which moderator, which kind of action, and how many",
							"Statistics for the server's administrators, with nothing about the members acted on",
							"Up to 2 years, as the server chooses"
						],
						[
							"The audit log: settings changes and moderation actions, and who made them",
							"Showing staff who did what",
							"30 / 60 days"
						]
					]}
				/>

				<h3>Transcripts</h3>
				<LegalTable
					head={["What", "Why", "How long"]}
					rows={[
						[
							"Copies of messages when they're purged or deleted in bulk, encrypted",
							"Keeping evidence after messages are gone",
							"14 / 30 days"
						],
						[
							"Images and files from those messages, saved to storage",
							"Keeping attachments viewable after Discord deletes them",
							"First held 24 hours, then deleted unless a transcript uses them; kept as long as a transcript does"
						]
					]}
				/>
				<p>
					A transcript's messages are encrypted in a way only its link can open: the
					key is in the part of the link after the <code>#</code>, which browsers
					never send to a server. We store the encrypted copy and can't read it
					without the link. Anyone who has the full link can read the transcript, so
					servers should only share links with people who need them. Saved images and
					files are stored separately and aren't covered by that encryption.
				</p>

				<h3>Automod</h3>
				<p>
					When automod is on, Repaint checks each new message against the server's
					rules as it arrives. Messages are checked in memory and not stored for
					automod. When a rule matches, the action and the matching message are
					recorded as evidence in the moderation records above.
				</p>

				<h3>AI Auto Moderation</h3>
				<p>
					This is <strong>off unless a server's staff turn it on</strong>, and only
					reads what they point it at.
				</p>
				<LegalTable
					head={["What", "Why", "How long"]}
					rows={[
						[
							"Messages, images and, if switched on, profile details (names, avatars, banners, server tags, statuses) sent for analysis",
							"Finding harmful content that word lists miss, in the categories the server chose",
							"Sent to our AI providers to be checked (see sharing)"
						],
						[
							"Signals and cases: what was found, scores, and the message or profile detail involved",
							"Letting staff review what the AI found and what was done",
							"Content up to 14 days; the rest 14 / 21 days"
						],
						[
							"Daily counts of what was found",
							"Statistics for staff, with no message content",
							"Up to 2 years, as the server chooses"
						]
					]}
				/>

				<h3>Account matching</h3>
				<p>
					Also part of AI Auto Moderation, and{" "}
					<strong>off unless a server switches it on</strong> for each part of a
					profile. It helps a server notice when someone it banned comes back on
					another account, and when a member changes their profile to impersonate or
					advertise.
				</p>
				<LegalTable
					head={["What", "Why", "How long"]}
					rows={[
						[
							"A fingerprint of each member's switched-on profile parts, as keyed hashes that can't be turned back into the original",
							"Noticing when a profile changes",
							"While matching is on in the server"
						],
						[
							"Names a member has used in the server",
							"Showing staff a member's recent names",
							"1 to 365 days, as the server sets (90 by default)"
						],
						[
							"For accounts the server banned or kicked: their names and an avatar fingerprint",
							"Noticing if they rejoin on another account",
							"For the period the server's rules set"
						],
						[
							"Pairs of accounts a server's rules linked, and the message that linked them",
							"Showing staff possible alternate accounts",
							"Until the server's staff remove the link"
						]
					]}
				/>
				<p>
					Account matching only compares accounts within the same server. It never
					builds a profile of anyone across servers, and its results are shown to
					that server's staff to decide on, not acted on by themselves unless the
					server set it up that way.
				</p>

				<h3>Your own settings</h3>
				<LegalTable
					head={["What", "Why", "How long"]}
					rows={[
						[
							"Highlights: the words you chose, the channels, and people you've muted from them",
							"Sending you a DM when your words come up",
							"Until you remove them"
						],
						[
							"Age confirmation: your Discord user ID (the number Discord gives every account), when you confirmed you're 18 or older, and that you did it in the dashboard. It's a click to confirm, so no ID documents are asked for or kept",
							"Only showing flagged adult content to moderators who confirmed their age",
							"Until you or we remove it, or the wording changes"
						],
						[
							"Custom command values and runs",
							"Running the server's custom commands",
							"Runs 14 days; values until the server removes them"
						]
					]}
				/>

				<h3>Server settings and plans</h3>
				<p>
					Each server's settings: which features are on, channels, roles, rules,
					message templates, webhooks for logs, its plan, plan keys it redeemed, and
					how much storage it uses. Kept while the server uses Repaint and after (see
					below).
				</p>

				<h3>Dashboard</h3>
				<LegalTable
					head={["What", "Why", "How long"]}
					rows={[
						[
							"Your Discord ID, username and avatar, and the servers you're in, from signing in with Discord (the identify and guilds scopes)",
							"Showing you the servers you can manage",
							"Your session lasts 12 hours"
						],
						[
							"Cookies for your session and sign-in (listed under cookies)",
							"Keeping you signed in, and protecting sign-in",
							"Up to 12 hours"
						]
					]}
				/>

				<h3>Plugin API</h3>
				<LegalTable
					head={["What", "Why", "How long"]}
					rows={[
						[
							"Plugin keys (stored hashed), when each was last used, and the IP address it was last used from",
							"Checking who's calling, and spotting a stolen key",
							"Until the key is deleted; the address is replaced on each use"
						],
						[
							"Signals plugins send about members",
							"Feeding the server's AI Auto Moderation cases",
							"Like other signals: 14 / 21 days"
						]
					]}
				/>

				<h3>Running the service</h3>
				<LegalTable
					head={["What", "Why", "How long"]}
					rows={[
						[
							"Error reports and service logs, which can include Discord IDs of servers, channels and members",
							"Finding and fixing problems, and keeping Repaint secure",
							"The server's error log 14 / 30 days; our logging and error providers keep theirs for a limited period set by our account with them"
						],
						[
							"This website's server logs: IP address, page and browser",
							"Security and keeping the site up",
							"A short time, then deleted"
						]
					]}
				/>
				<p>This website uses no cookies, analytics or trackers.</p>

				<h3>What we don't do</h3>
				<ul>
					<li>We don't sell or rent personal data, or share it for advertising.</li>
					<li>
						We don't use messages or anything else from Discord to train AI
						models, and our AI providers don't either under the terms we use them
						on.
					</li>
					<li>
						We don't read people's messages for our own interest. We only look at
						data when we need to, to keep Repaint running, fix a problem, answer a
						request, or meet the law.
					</li>
					<li>
						We don't intentionally collect sensitive data (like health, religion
						or sexuality). Messages can contain it, and when they do it's handled
						only as part of the moderation the server set up.
					</li>
				</ul>
			</>
		)
	},
	{
		id: "legal-bases",
		title: "Our legal bases",
		content: (
			<>
				<p>
					Data protection law, including the GDPR in the EU and the UK GDPR, asks us
					to say why we're allowed to process data. These are our reasons:
				</p>
				<LegalTable
					head={["Reason", "What it covers"]}
					rows={[
						[
							"Legitimate interests",
							"Most of Repaint: the message cache, moderation records, transcripts, automod, AI Auto Moderation, account matching, logs and security. The interest is keeping Discord communities safe and well run, for servers, their members and us. We've weighed it against people's rights: features are off by default, periods are short and capped, and the data stays within the server it came from."
						],
						[
							"Contract",
							"Things you ask for: signing in to the dashboard, your highlights, a server's plan."
						],
						[
							"Legal obligation",
							"Answering requests from you and from authorities, and keeping what the law requires us to keep."
						]
					]}
				/>
				<p>
					Where we rely on legitimate interests, you can object, as described in{" "}
					<a href="#rights">your rights</a>.
				</p>
			</>
		)
	},
	{
		id: "automated",
		title: "Automated decisions",
		content: (
			<>
				<p>
					Automod, AI Auto Moderation and join protection can act on their own:
					delete a message, time someone out, or kick or ban them. They only do this
					because a server's staff set rules telling them to, and only within that
					server.
				</p>
				<p>
					These decisions affect your place in one Discord community. They don't
					decide anything about you outside it. AI results can be wrong, which is why
					servers can send unsure results to their staff for review instead of
					acting.
				</p>
				<p>
					If an automatic action was taken against you, the server's staff can review
					and undo it. You can also ask us how the feature that acted works and what
					data it used, and we'll tell you.
				</p>
			</>
		)
	},
	{
		id: "sharing",
		title: "Who we share data with",
		content: (
			<>
				<p>
					We use a few service providers to run Repaint. They process data only on
					our instructions, under data processing terms.
				</p>
				<LegalTable
					head={["Who", "What for", "Where"]}
					rows={[
						[
							"Discord",
							"Everything Repaint does goes through Discord",
							"United States"
						],
						[
							"Cloudflare (R2)",
							"Saved images and files from transcripts",
							"Worldwide network"
						],
						[
							"TypeSafe AI (Jev)",
							"AI Auto Moderation's analysis, only for servers that turn it on",
							"United States"
						],
						[
							"OpenAI",
							"Checking flagged content for adult material before it's shown to staff, only for servers using AI Auto Moderation",
							"United States"
						],
						["Axiom", "Service logs", "United States"],
						["Sentry", "Error reports", "United States"],
						[
							"OVHcloud",
							"The dedicated server Repaint runs on, which holds its database and message cache",
							"United States"
						]
					]}
				/>
				<p>We also share data:</p>
				<ul>
					<li>
						<strong>With a server's staff</strong>, who see the data about their
						own server through Repaint.
					</li>
					<li>
						<strong>With plugins a server's admins connected</strong>. A plugin
						receives the cases and outcomes its server chose to send it. Plugins
						are run by other developers, who are responsible for what they do with
						it.
					</li>
					<li>
						<strong>In our support server</strong>, if you ask for help there.
						What you post is seen by the volunteers who answer and by other
						members, so don't post anything private.
					</li>
					<li>
						<strong>When the law requires it</strong>, for example a valid court
						order, and when needed to protect people from serious harm. We'll tell
						the people affected unless we're not allowed to.
					</li>
				</ul>
			</>
		)
	},
	{
		id: "transfers",
		title: "International transfers",
		content: (
			<>
				<p>
					Repaint stores and processes data in the United States, and so do most of
					the providers above. If you're outside the US, your data goes there when
					you use Repaint or are in a server that does. We look after Repaint
					remotely, sometimes from outside the United States, and the same safeguards
					apply when we do.
				</p>
				<p>
					Where data protection law requires a basis for that, we rely on the
					provider's certification under the EU-U.S. Data Privacy Framework where it
					has one, which the European Commission recognises as adequate. Otherwise we
					rely on the European Commission's Standard Contractual Clauses (with the UK
					addendum for UK data) in the provider's data processing terms.
				</p>
			</>
		)
	},
	{
		id: "retention",
		title: "How long we keep data",
		content: (
			<>
				<p>
					Each section above gives its period. In short: the message cache is kept 7
					or 14 days, AI content at most 14 days, logs at most 60 days, transcripts
					at most 30 days, and moderation records and settings until they're removed.
				</p>
				<p>
					<strong>When Repaint leaves a server</strong>, data with a set period keeps
					expiring on schedule. Moderation records and settings stay, so the server's
					history is still there if it adds Repaint back. A server's owner can ask us
					to delete all of a server's data at any time.
				</p>
				<p>
					Deleted data can stay in database backups for a short time, until the
					backups are replaced.
				</p>
			</>
		)
	},
	{
		id: "rights",
		title: "Your rights",
		content: (
			<>
				<p>Depending on where you live, you have the right to:</p>
				<ul>
					<li>
						<strong>Know and access</strong>: ask whether we have data about you,
						and get a copy.
					</li>
					<li>
						<strong>Correct</strong> data that's wrong.
					</li>
					<li>
						<strong>Delete</strong> data about you.
					</li>
					<li>
						<strong>Object</strong> to processing based on legitimate interests.
					</li>
					<li>
						<strong>Restrict</strong> processing while a question about it is
						settled.
					</li>
					<li>
						<strong>Portability</strong>: get data you gave us in a
						machine-readable form.
					</li>
					<li>
						<strong>Complain</strong> to a data protection authority (see below).
					</li>
				</ul>

				<h3>How to ask</h3>
				<p>
					To have your data erased, use the{" "}
					<Link to="/erasure">erasure request form</Link>, which has you sign in with
					Discord so we know the account is yours. For anything else, email{" "}
					<Mail to={PRIVACY_EMAIL} /> from any address, with your Discord user ID and
					what you'd like. We'll need to check the Discord account is yours before we
					share or delete anything, for example by asking you to send a code from
					that account. We don't charge for requests.
				</p>
				<p>
					We'll answer within 30 days. If a request is complex or we get many, we can
					take up to 60 days more, and we'll tell you why within the first 30.
				</p>

				<h3>When we can't delete everything</h3>
				<p>
					A moderation record exists because a server needs to remember what
					happened, for example to keep someone it banned from coming back, or to
					deal with harassment fairly. If you ask us to delete records like these,
					we'll weigh your request against the server's reasons and the safety of its
					members, as the law requires. Where the server's reasons win, we'll keep
					the record and tell you why. You can still complain to an authority.
				</p>
				<p>
					Deleting data we hold doesn't undo a server's decision. A ban or timeout is
					applied by Discord at the server's request, and only the server can lift
					it.
				</p>

				<h3>Data protection authorities</h3>
				<ul>
					<li>
						You can complain to the data protection authority where you live or
						work, or where you think the law was broken.
					</li>
					<li>
						In the EU or EEA, that's your own country's authority. In the UK, it's
						the{" "}
						<a href="https://ico.org.uk" rel="noreferrer">
							Information Commissioner's Office
						</a>
						.
					</li>
				</ul>

				<h3>United States</h3>
				<p>
					Some US states give their residents privacy rights, like California's CCPA.
					We'll honour the same requests (to know, correct and delete) from anyone,
					wherever they live. We don't sell or share personal data for advertising,
					so there's nothing to opt out of, and we won't treat you differently for
					making a request.
				</p>
			</>
		)
	},
	{
		id: "security",
		title: "Security",
		content: (
			<>
				<ul>
					<li>
						Data is encrypted in transit, and our server's disks and our file
						storage encrypt it at rest.
					</li>
					<li>Transcripts are encrypted with keys we never receive.</li>
					<li>
						Profile fingerprints are keyed hashes, and plugin keys are stored
						hashed.
					</li>
					<li>
						Each server's data is separate, and only that server's staff can see
						it in the dashboard.
					</li>
					<li>
						Only the operator has access to Repaint's servers and data. Volunteers
						don't.
					</li>
				</ul>
				<p>
					No system is perfectly secure. If a breach puts your data at risk, we'll
					tell the authority within 72 hours where the law requires it, tell Discord,
					and tell the people affected without undue delay.
				</p>
			</>
		)
	},
	{
		id: "children",
		title: "Children",
		content: (
			<>
				<p>
					Repaint isn't meant for children. Like Discord, you must be at least 13 to
					use it, or older where your country requires it. We don't knowingly collect
					data from anyone younger. If you think we have, email{" "}
					<Mail to={PRIVACY_EMAIL} /> and we'll delete it.
				</p>
				<p>
					Flagged adult content in the dashboard is only shown to moderators who
					confirm they're 18 or older.
				</p>
			</>
		)
	},
	{
		id: "cookies",
		title: "Cookies",
		content: (
			<>
				<p>
					This website sets no cookies. The dashboard only sets cookies it needs to
					work, so it doesn't ask for consent:
				</p>
				<LegalTable
					head={["Cookie", "What it does", "How long"]}
					rows={[
						["repaint_dashboard_session", "Keeps you signed in", "12 hours"],
						[
							"repaint_dashboard_oauth_state",
							"Protects signing in with Discord from forgery",
							"10 minutes"
						],
						[
							"repaint_dashboard_return",
							"Brings you back to the page you were on after signing in",
							"10 minutes"
						],
						[
							"repaint_dashboard_client",
							"An anonymous ID that limits how often sign-in can be tried",
							"15 minutes"
						]
					]}
				/>
				<p>
					In production these names start with <code>__Host-</code>, which means
					browsers only send them to the dashboard over HTTPS.
				</p>
			</>
		)
	},
	{
		id: "changes",
		title: "Changes to this policy",
		content: (
			<p>
				When this policy changes, we'll update the date at the top. If a change is
				significant, like a new kind of data or a new provider, we'll also announce it
				before it takes effect. Older versions are available on request.
			</p>
		)
	},
	{
		id: "contact",
		title: "Contact",
		content: (
			<p>
				For anything about privacy, including requests and complaints, email{" "}
				<Mail to={PRIVACY_EMAIL} />. For the rules of using Repaint, see the{" "}
				<Link to="/terms">terms of service</Link>.
			</p>
		)
	}
];

/**
 * The privacy policy.
 */
function PrivacyPage() {
	return (
		<LegalPage
			title="Privacy policy"
			updated={UPDATED}
			summary={
				<ul>
					<li>
						Repaint keeps only what its features need, mostly for short, fixed
						periods. Most features are off until a server turns them on.
					</li>
					<li>
						Servers decide how they moderate. If you were punished in a server,
						that was the server's call, and its staff can review it.
					</li>
					<li>
						Transcripts are encrypted with a key that lives only in the link. We
						can't read them.
					</li>
					<li>We don't sell data, use it for ads, or train AI on it.</li>
					<li>
						You can ask what we have about you, and to correct or delete it, at{" "}
						<Mail to={PRIVACY_EMAIL} />.
					</li>
				</ul>
			}
			sections={SECTIONS}
		/>
	);
}
