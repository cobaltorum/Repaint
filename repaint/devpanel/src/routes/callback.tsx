import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, type ReactNode } from "react";

import { SignInFrame } from "@/components/Panel";
import { finishDiscordSignIn } from "@/server/Auth";

export const Route = createFileRoute("/callback")({
	validateSearch: (search: Record<string, unknown>): { code?: string; state?: string } => ({
		code: typeof search.code === "string" ? search.code : undefined,
		state: typeof search.state === "string" ? search.state : undefined
	}),
	component: Callback
});

/**
 * Finishes the Discord step from the browser rather than the server render. The session cookie
 * is SameSite=Strict, so it only counts on requests this page makes itself, not on the redirect
 * back from Discord.
 *
 * @returns The page, while it works.
 */
function Callback(): ReactNode {
	const { code, state } = Route.useSearch();
	const navigate = useNavigate();
	const hasStarted = useRef(false);

	useEffect(() => {
		if (hasStarted.current) return;
		hasStarted.current = true;

		if (!code || !state) {
			void navigate({ to: "/login", search: { error: "discord" }, replace: true });
			return;
		}

		finishDiscordSignIn({ data: { code, state } })
			.then(result =>
				result === "code"
					? navigate({ to: "/code", replace: true })
					: navigate({ to: "/login", search: { error: result }, replace: true })
			)
			.catch(() =>
				navigate({ to: "/login", search: { error: "discord" }, replace: true })
			);
	}, [code, state, navigate]);

	return (
		<SignInFrame title="Signing in">
			<p className="text-muted-foreground" aria-live="polite">
				Checking with Discord…
			</p>
		</SignInFrame>
	);
}
