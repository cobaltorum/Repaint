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
		"Is Repaint free?",
		"Yes. Every feature is on Swatch, the free plan. Palette raises the limits, like how long messages and transcripts are kept, for big and busy servers."
	],
	[
		"Does Repaint read my server's messages?",
		"It checks each message against your rules as it arrives, and keeps a short cache (7 days on Swatch, the free plan) so it can log edits and deletions. Nobody reads them, and they're never sold or used to train AI."
	],
	[
		"Will the AI ban people by mistake?",
		"AI Auto Moderation is off until you turn it on, and you choose what each level of severity does. Send unsure calls to your mods as cases, and nothing happens without a person looking first."
	],
	[
		"Who can read a transcript?",
		"Only people with its link. A transcript's messages are encrypted, and the key lives in the link, so even Repaint's servers can't read them."
	],
	[
		"I was banned from a server that uses Repaint. Can you help?",
		"Each server makes its own moderation decisions, so talk to its staff. We can't overturn a server's ban. You can still ask us what data we hold about you."
	]
];

/**
 * The FAQ, beside a short heading.
 */
export function Faq() {
	return (
		<section className="mx-auto grid max-w-[1320px] gap-12 px-6 py-28 lg:grid-cols-[minmax(0,400px)_1fr]">
			<div className="rise">
				<h2 className="text-[40px] leading-[1.02] font-extrabold tracking-[-0.045em] text-balance sm:text-[56px]">
					Before you crack the lid
				</h2>
				<p className="mt-5 text-[18px] leading-[1.6] text-muted-foreground">
					Anything else? The{" "}
					<Link
						to="/privacy"
						className="font-semibold text-primary hover:text-[#c9cdfb]"
					>
						privacy policy
					</Link>{" "}
					covers exactly what's stored and for how long.
				</p>
			</div>
			<Accordion type="single" collapsible className="rise">
				{QUESTIONS.map(([question, answer]) => (
					<AccordionItem key={question} value={question}>
						<AccordionTrigger>{question}</AccordionTrigger>
						<AccordionContent>{answer}</AccordionContent>
					</AccordionItem>
				))}
			</Accordion>
		</section>
	);
}
