import { createFileRoute, redirect } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";

import { Notice, SignInFrame } from "@/components/Panel";
import { Button } from "@/components/ui/Button";
import { beginSignIn, getStage } from "@/server/Auth";

/** Why the last sign-in didn't finish. */
type SignInError = "refused" | "expired" | "discord";

/** What each error tells the person. */
const ERRORS: Record<SignInError, string> = {
	refused: "That Discord account isn't a Repaint developer.",
	expired: "The sign-in expired. Start again.",
	discord: "Discord didn't finish signing you in. Try again."
};

export const Route = createFileRoute("/login")({
	validateSearch: (search: Record<string, unknown>): { error?: SignInError } => ({
		error:
			search.error === "refused" ||
			search.error === "expired" ||
			search.error === "discord"
				? search.error
				: undefined
	}),
	beforeLoad: async () => {
		const stage = await getStage();

		if (stage === "ready") throw redirect({ to: "/" });
		if (stage === "code") throw redirect({ to: "/code" });
	},
	component: Login
});

/**
 * The first sign-in step: Discord.
 *
 * @returns The page.
 */
function Login(): ReactNode {
	const { error } = Route.useSearch();
	const [isLeaving, setLeaving] = useState(false);

	async function signIn(): Promise<void> {
		setLeaving(true);

		try {
			window.location.assign(await beginSignIn());
		} catch {
			setLeaving(false);
		}
	}

	return (
		<SignInFrame title="Sign in">
			<p className="max-w-[36ch] text-[16px] text-muted-foreground">
				For the people who run Repaint. You'll need Discord, then a code from your
				authenticator app.
			</p>
			{error ? <Notice>{ERRORS[error]}</Notice> : null}
			<Button
				size="lg"
				className="w-full"
				disabled={isLeaving}
				onClick={() => void signIn()}
			>
				{isLeaving ? "Opening Discord…" : "Continue with Discord"}
			</Button>
		</SignInFrame>
	);
}
