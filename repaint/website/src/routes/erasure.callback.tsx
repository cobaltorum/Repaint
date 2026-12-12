import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, type ReactNode } from "react";

import { finishErasureSignIn } from "@/lib/ErasureRequests";

export const Route = createFileRoute("/erasure/callback")({
	validateSearch: (search: Record<string, unknown>): { code?: string; state?: string } => ({
		code: typeof search.code === "string" ? search.code : undefined,
		state: typeof search.state === "string" ? search.state : undefined
	}),
	component: Callback
});

/**
 * Finishes the Discord sign-in from the browser, then goes back to the form. It runs here rather
 * than in the server render, so the SameSite=Strict cookie it sets counts on the next request.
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

		const finish =
			code && state
				? finishErasureSignIn({ data: { code, state } })
				: Promise.resolve(false);

		void finish
			.catch(() => false)
			.then(isDone =>
				navigate({
					to: "/erasure",
					search: isDone ? {} : { error: "discord" },
					replace: true
				})
			);
	}, [code, state, navigate]);

	return (
		<main className="grid min-h-[60dvh] place-items-center px-6">
			<p className="text-[17px] text-muted-foreground" aria-live="polite">
				Checking with Discord…
			</p>
		</main>
	);
}
