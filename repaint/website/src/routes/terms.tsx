import { Link, createFileRoute } from "@tanstack/react-router";

import { LegalPage, type LegalSection } from "@/components/legal/Legal";
import { originOf } from "@/lib/Head";
import { PRIVACY_EMAIL, pageHead } from "@/lib/Site";

export const Route = createFileRoute("/terms")({
	head: ({ matches }) =>
		pageHead({
			title: "Repaint | Terms of service",
			description:
				"The rules for using Repaint: what it is, what servers are responsible for, what's not allowed, and the legal fine print.",
			path: "/terms",
			origin: originOf(matches)
		}),
	component: TermsPage
});

/** When these terms last changed. Change it with every edit that changes what they say. */
const UPDATED = "December 17, 2026";

const Mail = () => <a href={`mailto:${PRIVACY_EMAIL}`}>{PRIVACY_EMAIL}</a>;

const SECTIONS: readonly LegalSection[] = [
	{
		id: "agreement",
		title: "These terms",
		content: (
			<>
				<p>
					These terms are an agreement between you and the operator of Repaint, an
					individual ("we", "us"). They cover the Repaint Discord bot, its dashboard,
					transcript viewer, Plugin API and this website (together, "Repaint").
				</p>
				<p>
					You accept them by adding Repaint to a server, using its commands or
					dashboard, or using the Plugin API. If you don't accept them, don't use
					Repaint. Members of a server that uses Repaint, who don't use it
					themselves, are covered by our <Link to="/privacy">privacy policy</Link>.
				</p>
				<p>
					You must be at least 13, or older where your country requires it, and
					allowed to use Discord. If you add Repaint to a server or use it for a
					group, you confirm you're allowed to do that for them.
				</p>
			</>
		)
	},
	{
		id: "discord",
		title: "Repaint and Discord",
		content: (
			<p>
				Repaint runs on Discord but isn't made by, affiliated with or endorsed by
				Discord. Your use of Discord, including in servers that use Repaint, is governed
				by{" "}
				<a href="https://discord.com/terms" rel="noreferrer">
					Discord's terms
				</a>{" "}
				and{" "}
				<a href="https://discord.com/guidelines" rel="noreferrer">
					community guidelines
				</a>
				. If Discord changes or limits what bots can do, Repaint may change or stop
				working in ways we can't control.
			</p>
		)
	},
	{
		id: "moderation",
		title: "Moderation decisions belong to servers",
		content: (
			<>
				<p>
					Repaint is a tool. Each server's staff decide whether to use it, how to set
					it up, what their rules are, and what happens to the people in their
					server. That includes actions Repaint takes automatically, which follow
					rules the server's staff set.
				</p>
				<p>So, to be clear:</p>
				<ul>
					<li>
						<strong>We don't moderate servers.</strong> We don't decide, review,
						approve or reverse warnings, timeouts, kicks, bans or any other action
						taken in a server, by its staff or by Repaint on their behalf.
					</li>
					<li>
						<strong>Nobody is owed a place in a server.</strong> Each server
						decides who it lets in. We can't make a server let you back in, and we
						won't ask it to.
					</li>
					<li>
						<strong>Appeals go to the server.</strong> If you disagree with a
						decision, talk to that server's staff. If you think a server broke
						Discord's rules, report it to Discord.
					</li>
					<li>
						<strong>We're not a party to disputes</strong> between you and a
						server, its staff or its members.
					</li>
				</ul>
				<p>
					None of this limits your rights over your personal data, which you can use
					as described in our{" "}
					<Link to="/privacy" hash="rights">
						privacy policy
					</Link>
					.
				</p>
			</>
		)
	},
	{
		id: "servers",
		title: "If you run a server",
		content: (
			<>
				<p>If you add Repaint to a server or manage it there, you agree to:</p>
				<ul>
					<li>Use it lawfully, and in line with Discord's terms and these terms.</li>
					<li>
						Tell your members that your server uses a moderation bot, for example
						in your rules, and link to our privacy policy.
					</li>
					<li>
						Take responsibility for how you set Repaint up and for the moderation
						decisions made in your server, including automatic ones.
					</li>
					<li>
						If you turn on saving files as evidence, take responsibility for
						what's kept in your evidence channel and who can see it. Never keep
						illegal content there: report it to Discord and delete it.
					</li>
					<li>
						Only give staff access to people you trust, and keep transcript links
						and plugin keys private.
					</li>
					<li>
						Not point features like logging, transcripts or account matching at
						people for reasons that have nothing to do with moderating your
						server.
					</li>
				</ul>
			</>
		)
	},
	{
		id: "ai",
		title: "Automatic and AI features",
		content: (
			<>
				<p>
					Automod, AI Auto Moderation, account matching and join protection make
					judgements by themselves. They'll sometimes get things wrong: miss
					something harmful, or flag something harmless. AI results are estimates,
					not facts, and account matching suggests links that may not be real.
				</p>
				<p>
					Servers should set these features up carefully, send unsure results to
					staff, and check before acting on anything serious. We don't promise any
					feature will catch everything or never make mistakes.
				</p>
			</>
		)
	},
	{
		id: "acceptable-use",
		title: "What you can't do",
		content: (
			<>
				<p>Don't use Repaint to:</p>
				<ul>
					<li>Break the law, or Discord's terms or community guidelines.</li>
					<li>Harass, stalk, dox or track people, inside or outside a server.</li>
					<li>
						Collect or export people's data for anything other than moderating
						your server.
					</li>
					<li>
						Get around Repaint's limits, plans or security, or someone else's
						access to a server's settings.
					</li>
					<li>
						Overload, scrape, copy, reverse engineer or attack Repaint or its
						providers.
					</li>
					<li>Pretend to be Repaint, us, or Discord.</li>
				</ul>
			</>
		)
	},
	{
		id: "content",
		title: "Your content",
		content: (
			<>
				<p>
					You keep ownership of what you and your server put into Repaint: messages,
					settings, message templates and the rest. You give us permission to store,
					copy and process it only as needed to run Repaint for you, as described in
					our privacy policy. That permission ends when the content is deleted.
				</p>
				<p>
					Anyone with a transcript's full link can read it, and we can't recover a
					link that's lost, because we don't have its key.
				</p>
				<p>
					Repaint's software, design, name and logo are ours. These terms don't give
					you any right to them, beyond using Repaint as offered.
				</p>
			</>
		)
	},
	{
		id: "plugins",
		title: "Plugin API",
		content: (
			<>
				<p>If you build or run a plugin, you also agree to:</p>
				<ul>
					<li>
						Keep your plugin keys secret, and rotate one straight away if it
						leaks.
					</li>
					<li>Stay within the API's limits.</li>
					<li>
						Only send signals that are accurate, that you're allowed to send, and
						that help the server moderate.
					</li>
					<li>
						Handle any data you receive lawfully, under your own privacy policy.
						You're responsible for your plugin and what it does with data, not us.
					</li>
				</ul>
				<p>
					A server's admins decide which plugins to trust, and can revoke a plugin's
					access at any time.
				</p>
			</>
		)
	},
	{
		id: "plans",
		title: "Plans and keys",
		content: (
			<>
				<p>
					Repaint has a free plan, Swatch, and a plan with higher limits, Palette.
					Palette has no price yet. If we start charging for it, we'll publish the
					price and any extra terms before anyone is charged, and nothing will be
					charged without your agreement.
				</p>
				<p>
					Plan keys have no cash value, can't be resold, and can be revoked if they
					were obtained or used against these terms. When a server's plan ends or
					drops to Swatch, its limits drop too, and data over Swatch's limits can be
					cleaned up under its storage rules.
				</p>
			</>
		)
	},
	{
		id: "availability",
		title: "Changes and availability",
		content: (
			<p>
				Repaint is run by one person and offered as it is. We may change, add or remove
				features, limits and plans, and Repaint may sometimes be slow or unavailable.
				We'll try to give notice of changes that significantly affect servers, but we
				don't promise any level of uptime, and we may stop offering Repaint altogether.
				If we do, we'll give reasonable notice where we can.
			</p>
		)
	},
	{
		id: "termination",
		title: "Suspension and ending",
		content: (
			<>
				<p>
					You can stop using Repaint at any time, and remove it from your server by
					kicking it. A server's owner can also ask us to delete its data.
				</p>
				<p>
					We can limit, suspend or end anyone's or any server's use of Repaint,
					including by leaving a server, if they break these terms, put Repaint, its
					users or others at risk, or if the law or Discord requires it. We'll act in
					proportion, and when we do, we'll explain why, unless the law doesn't allow
					it or it would put someone at risk. If you think we got it wrong, email{" "}
					<Mail /> and we'll look at it again.
				</p>
			</>
		)
	},
	{
		id: "reports",
		title: "Reporting illegal content and contacting us",
		content: (
			<>
				<p>
					Our single point of contact, for authorities and for users, is <Mail />.
					You can write to us in English.
				</p>
				<p>
					If you believe something Repaint stores or shows is illegal, for example in
					a transcript, email us with where it is (such as the transcript link) and
					why you believe it's illegal. We'll review it carefully and objectively,
					act where we should, and tell you what we decided. Content inside a Discord
					server itself should be reported to Discord, which hosts it.
				</p>
			</>
		)
	},
	{
		id: "disclaimers",
		title: "Disclaimers",
		content: (
			<p>
				To the extent the law allows, Repaint is provided "as is" and "as available",
				without warranties of any kind, express or implied, including that it'll be fit
				for a particular purpose, accurate, uninterrupted, secure or free of errors.
				We're not responsible for what servers, their staff, their members, plugins or
				Discord do, or for content people post.
			</p>
		)
	},
	{
		id: "liability",
		title: "Limits on our liability",
		content: (
			<>
				<p>
					To the extent the law allows, we aren't liable for indirect, incidental,
					special, consequential or punitive damages, or for lost profits, revenue,
					data, reputation or community, arising from Repaint or these terms. That
					includes moderation decisions made in a server, by its staff or by Repaint
					on their behalf.
				</p>
				<p>
					To the extent the law allows, our total liability for all claims about
					Repaint is limited to the greater of what you paid us for Repaint in the 12
					months before the claim, or 50 euros.
				</p>
				<p>
					Nothing in these terms limits liability that can't be limited by law, such
					as for death or personal injury caused by negligence, for fraud, or for
					harm caused intentionally or by gross negligence, and nothing takes away
					rights you have as a consumer under the law where you live.
				</p>
			</>
		)
	},
	{
		id: "indemnity",
		title: "Your responsibility for claims",
		content: (
			<p>
				To the extent the law allows, if you run or moderate a server with Repaint, or
				run a plugin, you'll cover our reasonable costs, including legal fees, of any
				claim made against us by someone else because of how you set up or used Repaint,
				the moderation decisions made in your server, your plugin, or your breaking
				these terms. We'll tell you about the claim promptly and let you take part in
				defending it.
			</p>
		)
	},
	{
		id: "disputes",
		title: "Disputes",
		content: (
			<>
				<p>
					<strong>Talk to us first.</strong> Before starting any legal claim, email{" "}
					<Mail /> with what the problem is and what you want, and give us 30 days to
					try to solve it. Most things can be sorted out this way.
				</p>
				<p>
					<strong>Law and courts.</strong> These terms are governed by the laws of
					the State of Oregon, United States, without regard to its conflict of laws
					rules, and the state courts in Washington County, Oregon, and the federal
					courts for the District of Oregon have exclusive jurisdiction. If you're a
					consumer, you also keep the protection of the mandatory laws of the country
					you live in, and can bring a claim in its courts where those laws allow.
				</p>
				<p>
					<strong>Individual claims.</strong> To the extent the law allows, claims
					can only be brought individually, not as a plaintiff or class member in a
					class, collective or representative action.
				</p>
				<p>
					<strong>Time limit.</strong> To the extent the law allows, a claim must be
					brought within one year of when it arose.
				</p>
			</>
		)
	},
	{
		id: "changes",
		title: "Changes to these terms",
		content: (
			<p>
				We may update these terms. We'll change the date at the top, and announce
				significant changes at least 14 days before they take effect, unless a change is
				needed sooner for legal or safety reasons. If you keep using Repaint after a
				change takes effect, the new terms apply. If you don't agree, stop using
				Repaint.
			</p>
		)
	},
	{
		id: "general",
		title: "The rest",
		content: (
			<ul>
				<li>
					These terms and our privacy policy are the whole agreement between us about
					Repaint.
				</li>
				<li>
					If part of these terms can't be enforced, the rest still applies, and that
					part applies as far as it can.
				</li>
				<li>Not enforcing a part of these terms isn't giving up the right to.</li>
				<li>
					You can't transfer these terms to someone else. We can, if Repaint is
					passed on to a new operator, who would then be bound by them.
				</li>
				<li>
					If a translation of these terms differs from this English version, this
					version applies.
				</li>
			</ul>
		)
	}
];

/**
 * The terms of service.
 */
function TermsPage() {
	return (
		<LegalPage
			title="Terms of service"
			updated={UPDATED}
			summary={
				<ul>
					<li>Repaint is a tool. Servers decide how they moderate, not us.</li>
					<li>
						If you were punished in a server, take it up with that server's staff.
						We can't make a server let you back in.
					</li>
					<li>
						If you run a server, you're responsible for how you set Repaint up and
						the decisions made with it.
					</li>
					<li>Don't use Repaint to harass, track or collect data on people.</li>
					<li>
						Repaint is offered as it is, by one person, with limits on our
						liability. Talk to us at <Mail /> before anything goes legal.
					</li>
				</ul>
			}
			sections={SECTIONS}
		/>
	);
}
