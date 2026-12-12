import { createFileRoute, redirect } from "@tanstack/react-router";
import { useState } from "react";
import { PaintLoader } from "@/components/Paint";
import { ServerFrame } from "@/components/ServerPicker";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/Utils";
import { getAuthenticatedUser } from "@/server/Auth";

export const Route = createFileRoute("/login")({
	validateSearch: (search: Record<string, unknown>): { error?: "expired" | "discord" } => ({
		error: search.error === "expired" || search.error === "discord" ? search.error : undefined
	}),
	beforeLoad: async () => {
		if (await getAuthenticatedUser()) throw redirect({ to: "/" });
	},
	component: Login
});

/**
 * Log in with Discord, in the old dashboard's frame.
 */
function Login() {
	const { error } = Route.useSearch();
	const [isPending, setPending] = useState(false);

	return (
		<ServerFrame label="Log in" busy={isPending} className="relative">
			<div
				className={cn(
					"absolute inset-0 flex flex-col items-center justify-center gap-5 p-6 text-center transition-[opacity,translate] duration-150 ease-in",
					isPending && "-translate-y-4 opacity-0"
				)}
				inert={isPending}
			>
				<p className="max-w-[38ch] text-[16.5px] text-muted-foreground">
					Log in with Discord to view and manage your servers.
				</p>
				{error ? (
					<p
						role="alert"
						className="rounded-[10px] bg-destructive/15 px-4 py-2.5 text-destructive"
					>
						{error === "expired"
							? "Your sign-in expired. Try again."
							: "Discord didn't finish signing you in. Try again."}
					</p>
				) : null}
				<Button
					asChild
					size="lg"
					onClick={event => {
						event.preventDefault();
						if (isPending) return;

						setPending(true);
						// The panel fades out first, so leaving for Discord doesn't feel like a jump.
						window.setTimeout(() => window.location.assign("/auth"), 150);
					}}
				>
					<a href="/auth" aria-disabled={isPending}>
						<DiscordLogo />
						Log in with Discord
					</a>
				</Button>
			</div>
			{isPending ? (
				<PaintLoader
					label="Connecting to Discord"
					className="absolute inset-0 animate-in delay-100 duration-200 fill-mode-backwards fade-in slide-in-from-bottom-3"
				/>
			) : null}
		</ServerFrame>
	);
}

/**
 * Discord's logo.
 */
function DiscordLogo() {
	return (
		<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="size-[22px]">
			<path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515l-.687 1.286a18.27 18.27 0 0 0-5.487 0l-.696-1.286a19.74 19.74 0 0 0-4.885 1.515C.533 9.046-.32 13.58.099 18.057a19.9 19.9 0 0 0 6.108 3.086l1.27-2.1a13.11 13.11 0 0 1-1.88-.9l.44-.34c3.928 1.793 8.18 1.793 12.062 0l.44.34a12.3 12.3 0 0 1-1.88.9l1.27 2.1a19.84 19.84 0 0 0 6.034-3.086c.5-5.177-.838-9.674-3.58-13.687ZM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419s.955-2.418 2.157-2.418 2.176 1.095 2.157 2.418c0 1.334-.955 2.419-2.157 2.419Zm7.975 0c-1.184 0-2.157-1.085-2.157-2.419s.954-2.418 2.157-2.418 2.176 1.095 2.157 2.418c0 1.334-.946 2.419-2.157 2.419Z" />
		</svg>
	);
}
