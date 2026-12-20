import { Link } from "@tanstack/react-router";
import {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger
} from "@/components/ui/Accordion";

/** The questions people ask before adding a moderation bot, answered from what Repaint does. */
const QUESTIONS: readonly (readonly [string, string])[] = [
	[
		"My server used Rhenium. What happens to it?",
		"Rhenium is now Repaint. Your settings, highlights, quick actions and running temporary bans are copied over, and you don't need to invite the bot again. If your server changed who can use a command, Repaint waits for you to confirm those permissions on the dashboard."
	],
	[
		"Does Repaint read my server's messages?",
		"It checks each message against your rules as it arrives. It also keeps a copy for a short time, 7 days on the Swatch plan, so it can log edits and deletions. Messages are never sold or used to train AI."
	],
	[
		"Can the AI punish someone by mistake?",
		"It can be wrong, so you decide what it may do. AI Auto Moderation is off until you turn it on, and you can have it only alert your mods, who then make the decision."
	],
	[
		"Who can read a transcript?",
		"Anyone who has its link. The messages are encrypted and the key is only in the link, so Repaint's own servers can't read them."
	],
	[
		"Is Repaint open source?",
		"Yes. The code for the bot, the dashboard and this site is on GitHub, under the AGPL 3.0 license."
	],
	[
		"I was banned from a server that uses Repaint. Can you unban me?",
		"No. Each server makes its own decisions, so ask its staff. You can ask us what data we have about you."
	]
];

/**
 * The FAQ, as a column of rows that open.
 */
export function Faq() {
	return (
		<section className="mx-auto max-w-[820px] px-6 py-16 sm:py-20">
			<h2 className="fade text-[28px] leading-[1.15] font-bold tracking-[-0.03em] text-balance sm:text-[34px] text-center">
				Questions people ask
			</h2>
			<Accordion type="single" collapsible className="fade mt-8 flex flex-col gap-2">
				{QUESTIONS.map(([question, answer]) => (
					<AccordionItem
						key={question}
						value={question}
						className="rounded-xl border-0 bg-card px-5"
					>
						<AccordionTrigger className="py-4">{question}</AccordionTrigger>
						<AccordionContent>{answer}</AccordionContent>
					</AccordionItem>
				))}
			</Accordion>
			<p className="mt-6 text-center text-muted-foreground">
				The{" "}
				<Link
					to="/privacy"
					className="font-semibold text-lilac underline-offset-4 hover:underline"
				>
					privacy policy
				</Link>{" "}
				lists what Repaint stores, and for how long.
			</p>
		</section>
	);
}
