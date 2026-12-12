import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import { useState, type FormEvent, type ReactNode } from "react";

import { Button } from "@/components/ui/Button";
import { getErasureState, sendErasureRequest, startErasureSignIn } from "@/lib/ErasureRequests";
import { originOf } from "@/lib/Head";
import { PRIVACY_EMAIL, pageHead } from "@/lib/Site";

export const Route = createFileRoute("/erasure")({
	head: ({ matches }) =>
		pageHead({
			title: "Repaint | Ask for your data to be erased",
			description:
				"Ask Repaint to erase the data it holds about your Discord account. Sign in with Discord to prove the account is yours.",
			path: "/erasure",
			origin: originOf(matches)
		}),
	validateSearch: (search: Record<string, unknown>): { error?: "discord" } => ({
		error: search.error === "discord" ? "discord" : undefined
	}),
	loader: () => getErasureState(),
	component: ErasurePage
});

/**
 * Where someone asks for their data to be erased: sign in with Discord, then send the request.
 *
 * @returns The page.
 */
function ErasurePage(): ReactNode {
	const state = Route.useLoaderData();
	const { error } = Route.useSearch();
	const [sent, setSent] = useState<"sent" | "waiting" | null>(null);

	return (
		<main className="mx-auto max-w-[680px] px-5 pt-14 pb-24 sm:px-6 sm:pt-16">
			<h1 className="text-[36px] leading-[1.1] font-bold tracking-[-0.03em] sm:text-[44px]">
				Ask for your data to be erased
			</h1>
			<p className="mt-4 text-[17px] leading-relaxed text-muted-foreground">
				Repaint will look at everything it holds about your Discord account and erase
				it, or tell you why something has to stay, within 30 days. The{" "}
				<Link
					to="/privacy"
					hash="rights"
					className="text-lilac underline underline-offset-4"
				>
					privacy policy
				</Link>{" "}
				explains what can and can't be erased.
			</p>
			<section className="mt-8 rounded-[14px] bg-card p-5 shadow-[0_0_0_1px_rgb(255_255_255/0.06)] sm:p-7">
				{sent ? (
					<Sent outcome={sent} />
				) : state.status === "off" ? (
					<p className="text-[16px]">
						Send your request by email to{" "}
						<a href={`mailto:${PRIVACY_EMAIL}`} className="text-lilac underline">
							{PRIVACY_EMAIL}
						</a>
						, with your Discord user ID.
					</p>
				) : state.status === "signed_out" ? (
					<SignIn hasFailed={error === "discord"} />
				) : (
					<RequestForm username={state.identity.username} onSent={setSent} />
				)}
			</section>
		</main>
	);
}

/**
 * The first step: signing in with Discord.
 *
 * @param props Whether the last sign-in failed.
 * @returns The step.
 */
function SignIn({ hasFailed }: { readonly hasFailed: boolean }): ReactNode {
	const [isLeaving, setLeaving] = useState(false);

	return (
		<div className="grid gap-4">
			<h2 className="text-[20px] font-semibold">First, sign in with Discord</h2>
			<p className="text-[16px] text-muted-foreground">
				This proves the account is yours, so nobody can ask to erase someone else's
				data. Repaint only reads your user ID and username, and forgets the sign-in once
				your request is sent.
			</p>
			{hasFailed ? (
				<p
					role="alert"
					className="rounded-[10px] bg-destructive/15 px-4 py-2.5 text-destructive"
				>
					Discord didn't finish signing you in. Try again.
				</p>
			) : null}
			<Button
				size="lg"
				className="w-full sm:w-auto sm:justify-self-start"
				disabled={isLeaving}
				onClick={async () => {
					setLeaving(true);
					window.location.assign(
						await startErasureSignIn().catch(() => "/erasure?error=discord")
					);
				}}
			>
				{isLeaving ? "Opening Discord…" : "Continue with Discord"}
			</Button>
		</div>
	);
}

/**
 * The second step: what they'd like, and sending it.
 *
 * @param props Who signed in, and what to do once it's sent.
 * @returns The form.
 */
function RequestForm({
	username,
	onSent
}: {
	readonly username: string;
	readonly onSent: (outcome: "sent" | "waiting") => void;
}): ReactNode {
	const router = useRouter();
	const [note, setNote] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [isSending, setSending] = useState(false);

	async function send(event: FormEvent): Promise<void> {
		event.preventDefault();
		setSending(true);
		setError(null);

		try {
			onSent(await sendErasureRequest({ data: { note } }));
		} catch (failure) {
			setError(
				failure instanceof Error ? failure.message : "That didn't send. Try again."
			);
			await router.invalidate();
		} finally {
			setSending(false);
		}
	}

	return (
		<form onSubmit={event => void send(event)} className="grid gap-4">
			<p className="text-[16px]">
				Signed in as <strong>{username}</strong>.
			</p>
			<label htmlFor="note" className="grid gap-2 text-[16px] font-semibold">
				Anything we should know (optional)
				<textarea
					id="note"
					value={note}
					maxLength={2_000}
					onChange={event => setNote(event.target.value)}
					placeholder="For example, a server you'd like us to check, or only some of your data."
					className="min-h-32 rounded-[10px] border border-white/10 bg-background p-3 text-[16px] font-normal outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
				/>
			</label>
			{error ? (
				<p
					role="alert"
					className="rounded-[10px] bg-destructive/15 px-4 py-2.5 text-destructive"
				>
					{error}
				</p>
			) : null}
			<Button
				type="submit"
				size="lg"
				className="w-full sm:w-auto sm:justify-self-start"
				disabled={isSending}
			>
				{isSending ? "Sending…" : "Send the request"}
			</Button>
		</form>
	);
}

/**
 * What happens next, once it's sent.
 *
 * @param props Whether it was sent, or one was already waiting.
 * @returns The message.
 */
function Sent({ outcome }: { readonly outcome: "sent" | "waiting" }): ReactNode {
	return outcome === "sent" ? (
		<div className="grid gap-2">
			<h2 className="text-[20px] font-semibold">Request sent</h2>
			<p className="text-[16px] text-muted-foreground">
				We'll answer within 30 days. If you have questions in the meantime, email{" "}
				<a href={`mailto:${PRIVACY_EMAIL}`} className="text-lilac underline">
					{PRIVACY_EMAIL}
				</a>
				.
			</p>
		</div>
	) : (
		<div className="grid gap-2">
			<h2 className="text-[20px] font-semibold">You already have a request waiting</h2>
			<p className="text-[16px] text-muted-foreground">
				We'll answer it within 30 days of when you sent it. To add something, email{" "}
				<a href={`mailto:${PRIVACY_EMAIL}`} className="text-lilac underline">
					{PRIVACY_EMAIL}
				</a>
				.
			</p>
		</div>
	);
}
