import { useLocation } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle
} from "@/components/ui/Dialog";
import type { Server } from "@/lib/Types";

/**
 * Tells someone opening a server that moved from v1 that Rhenium is now Repaint, and what came with it.
 * It shows once per server in each browser.
 */
export function Welcome({
	server,
	isLocked
}: {
	readonly server: Server;
	/** Whether its command permissions still have to be synced. */
	readonly isLocked: boolean;
}) {
	const { id, isFromV1 } = server;
	const isSyncing = useLocation({
		select: ({ state }) => state.permissionSync !== undefined
	});
	// Coming back from Discord, the sync's progress is what to look at.
	const [canOpen] = useState(!isSyncing);
	const [isOpen, setOpen] = useState(false);

	// Only the browser knows whether it was shown, so it can't be decided before this.
	useEffect(() => {
		if (!canOpen || !isWelcomeDue({ id, isFromV1 })) return;

		// Opened from the server list, the roller is still painting the page. Nothing can be used
		// until it's done and the welcome is up.
		const { body } = document;
		let isCurrent = true;
		const open = () => {
			if (!isCurrent) return;

			body.inert = false;
			setOpen(true);
		};

		body.inert = true;
		Promise.resolve(document.activeViewTransition?.finished).then(open, open);

		return () => {
			isCurrent = false;
			body.inert = false;
		};
	}, [canOpen, id, isFromV1]);

	const close = () => {
		setOpen(false);

		try {
			localStorage.setItem(storageKey(server.id), "1");
		} catch {
			// isWelcomeDue never shows it to a browser that can't remember.
		}
	};

	return (
		<Dialog open={isOpen} onOpenChange={next => !next && close()}>
			<DialogContent className="top-[50%] max-h-[calc(100dvh-2rem)] translate-y-[-50%] gap-0 overflow-y-auto rounded-[10px] border-0 bg-background p-0 shadow-[0_24px_64px_rgb(0_0_0/0.5)] sm:max-w-[500px]">
				<div
					aria-hidden="true"
					className="flex items-center justify-center gap-6 bg-card py-9 max-sm:gap-4 max-sm:py-7"
				>
					{/* The bucket has space around it in its file, so its box is larger to look the same size. */}
					<span className="grid size-24 place-items-center">
						<img
							src="/branding/rhenium.svg"
							alt=""
							className="size-[68px] animate-in opacity-60 duration-300 fill-mode-backwards fade-in"
						/>
					</span>
					<svg
						viewBox="0 0 72 24"
						fill="none"
						strokeWidth="3.5"
						strokeLinecap="round"
						strokeLinejoin="round"
						className="w-[72px] stroke-primary max-sm:w-14"
					>
						<path
							d="M3 12h65"
							pathLength={1}
							strokeDasharray={1}
							className="animate-[arrow-draw_380ms_var(--ease-out-quint)_200ms_backwards] motion-reduce:animate-none"
						/>
						<path
							d="M59 3l9 9-9 9"
							className="animate-in delay-[360ms] duration-200 fill-mode-backwards fade-in slide-in-from-left-2 motion-reduce:animate-none"
						/>
					</svg>
					<img
						src="/branding/repaint.svg"
						alt=""
						className="size-24 animate-in delay-[420ms] duration-[420ms] ease-out-quint fill-mode-backwards fade-in zoom-in-75 motion-reduce:animate-none"
					/>
				</div>
				<div className="px-7 pt-6 pb-7 max-sm:px-5 max-sm:pb-5">
					<DialogTitle className="text-[24px] leading-tight font-bold tracking-[-0.015em]">
						Rhenium is now Repaint
					</DialogTitle>
					<DialogDescription className="mt-2 text-base break-words">
						We migrated the settings for "{server.name}" over for you. Highlights,
						quick actions, and the rest of your data is all here.
					</DialogDescription>
					{isLocked ? (
						<p className="mt-3 text-base text-muted-foreground">
							<strong className="font-semibold text-foreground">
								There's one step left.
							</strong>{" "}
							Discord only lets a user set who can use each command, so Repaint
							stays off until you sync your previous command permissions.
						</p>
					) : null}
					<DialogFooter className="mt-6">
						<DialogClose asChild>
							<Button size="lg">
								{isLocked ? "Continue to sync" : "Okay, thanks!"}
							</Button>
						</DialogClose>
					</DialogFooter>
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * Checks whether a server's welcome should show: it moved from v1, and this browser hasn't shown it yet.
 *
 * @param server The server.
 * @returns Whether it should. Never where the browser can't remember, or it would show every time.
 */
function isWelcomeDue(server: Pick<Server, "id" | "isFromV1">): boolean {
	if (!server.isFromV1) return false;

	try {
		return localStorage.getItem(storageKey(server.id)) === null;
	} catch {
		return false;
	}
}

/**
 * Where a browser remembers that a server's welcome was shown.
 */
function storageKey(guildId: string): string {
	return `repaint:welcomed:${guildId}`;
}
