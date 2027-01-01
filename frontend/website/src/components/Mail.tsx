import { CONTACT_EMAIL } from "@/lib/Site";

/**
 * A link to an email address, the general one unless told otherwise. The comments stop Cloudflare from rewriting the address, which
 * would make the page differ from what React expects, so React would draw the whole page again.
 */
export function Mail({
	to = CONTACT_EMAIL,
	className = ""
}: {
	readonly to?: string;
	readonly className?: string;
}) {
	return (
		<span
			dangerouslySetInnerHTML={{
				__html: `<!--email_off--><a href="mailto:${to}" class="${className}">${to}</a><!--/email_off-->`
			}}
		/>
	);
}
