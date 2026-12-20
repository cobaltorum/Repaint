import { PRIVACY_EMAIL } from "@/lib/Site";

/**
 * A link to the contact address. The comments stop Cloudflare from rewriting the address, which
 * would make the page differ from what React expects, so React would draw the whole page again.
 */
export function Mail({ className = "" }: { readonly className?: string }) {
	return (
		<span
			dangerouslySetInnerHTML={{
				__html: `<!--email_off--><a href="mailto:${PRIVACY_EMAIL}" class="${className}">${PRIVACY_EMAIL}</a><!--/email_off-->`
			}}
		/>
	);
}
