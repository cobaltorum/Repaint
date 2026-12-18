import { useLocation, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { LockKeyhole, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { SLOW_SPIN } from "@/components/Shell";
import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import type { Workspace } from "@/lib/Types";
import { cn } from "@/lib/Utils";
import {
	beginPermissionSync,
	completePermissionSync,
	skipPermissionSync,
	type SyncUpdate
} from "@/server/PermissionSync";

declare module "@tanstack/react-router" {
	interface HistoryState {
		/** What Discord sent back to finish a permission sync with. It works once. */
		permissionSync?: { readonly code: string; readonly state: string };
	}
}

/**
 * What a server from v1 sees until its command permissions are synced: why Repaint is locked, the
 * buttons that start the sync or go without it, and how far the sync is once Discord allowed it.
 */
export function PermissionSync({
	workspace,
	commands,
	onUnlocked
}: {
	readonly workspace: Workspace;
	/** The commands whose permissions are waiting. */
	readonly commands: readonly string[];
	/** Called once the server is unlocked, with what to tell the member. */
	readonly onUnlocked: (notice: string) => Promise<void>;
}) {
	const begin = useServerFn(beginPermissionSync);
	const skip = useServerFn(skipPermissionSync);
	const complete = useServerFn(completePermissionSync);
	const pending = useLocation({ select: location => location.state.permissionSync });
	const hasSynced = useRef(false);
	const navigate = useNavigate();
	const [isSyncing, setSyncing] = useState(pending !== undefined);
	const [progress, setProgress] = useState<Extract<SyncUpdate, { done: number }> | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const [isStarting, setStarting] = useState(false);
	const [isConfirmingSkip, setConfirmingSkip] = useState(false);
	const [isSkipping, setSkipping] = useState(false);
	const names = commands.map(commandLabel);

	const sync = async (data: { readonly code: string; readonly state: string }) => {
		try {
			// Taken out of the history entry first, so loading the page again doesn't send it twice.
			await navigate({
				to: ".",
				state: previous => ({ ...previous, permissionSync: undefined }),
				replace: true,
				resetScroll: false
			});

			for await (const update of await complete({ data })) {
				if ("problem" in update) throw new Error(update.problem);

				if ("isUnlocked" in update) {
					await onUnlocked("Command permissions synced. Repaint is unlocked.");
					return;
				}

				setProgress(update);
			}

			throw new Error("The connection was lost before the sync finished. Sync again.");
		} catch (error) {
			setProblem(
				error instanceof Error ? error.message : "The sync didn't finish. Sync again."
			);
			setSyncing(false);
		}
	};

	useEffect(() => {
		if (!pending || hasSynced.current) return;

		hasSynced.current = true;
		void sync(pending);
	});

	const start = async () => {
		setStarting(true);

		try {
			window.location.assign(
				await begin({
					data: { guildId: workspace.server.id, csrfToken: workspace.csrfToken }
				})
			);
		} catch (error) {
			setStarting(false);
			toast.error("Couldn't start the sync", {
				description: error instanceof Error ? error.message : undefined
			});
		}
	};

	const startFromScratch = async () => {
		setSkipping(true);

		try {
			await skip({
				data: { guildId: workspace.server.id, csrfToken: workspace.csrfToken }
			});
			setConfirmingSkip(false);
			await onUnlocked(
				"Repaint is unlocked. Choose who can use each command under Server Settings > Integrations on Discord."
			);
		} catch (error) {
			toast.error("Couldn't unlock the server", {
				description: error instanceof Error ? error.message : undefined
			});
		} finally {
			setSkipping(false);
		}
	};

	if (isSyncing) return <SyncProgress progress={progress} />;

	return (
		<section
			aria-labelledby="permission-sync"
			className="mb-7 rounded-[10px] bg-card px-6 py-6"
		>
			<LockKeyhole aria-hidden="true" className="size-7 text-warning" />
			<h2
				id="permission-sync"
				className="mt-3 text-[22px] font-semibold tracking-[-0.01em]"
			>
				Sync your command permissions to unlock Repaint
			</h2>
			<p className="mt-1.5 max-w-[68ch] text-base text-muted-foreground">
				In v1, your server limited who can use the commands below. Discord needs a user
				to set that again, so Repaint stays off until you do.
			</p>
			{problem ? (
				<p role="alert" className="mt-3 max-w-[68ch] text-base text-destructive">
					{problem}
				</p>
			) : null}
			<ul aria-label="Commands to sync" className="mt-3.5 flex flex-wrap gap-1.5">
				{names.map(name => (
					<li
						key={name}
						className="rounded-[6px] bg-secondary px-2.5 py-1 text-[15px] font-medium text-foreground"
					>
						{name}
					</li>
				))}
			</ul>
			<div className="mt-5 flex flex-wrap gap-2">
				<Button
					size="lg"
					disabled={isStarting || isSkipping}
					aria-busy={isStarting}
					onClick={() => void start()}
					className="max-w-full whitespace-normal max-sm:h-auto max-sm:py-2.5"
				>
					<RefreshCw aria-hidden="true" className={cn(isStarting && SLOW_SPIN)} />
					Sync Command Permissions from v1
				</Button>
				<Button
					size="lg"
					variant="secondary"
					disabled={isStarting || isSkipping}
					onClick={() => setConfirmingSkip(true)}
				>
					Start from scratch
				</Button>
			</div>
			<p className="mt-3 text-[15px] text-subtle">
				You need the Manage Server and Manage Roles permissions.
			</p>

			<Dialog
				open={isConfirmingSkip}
				onOpenChange={isOpen => !isSkipping && setConfirmingSkip(isOpen)}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Start without your v1 permissions?</DialogTitle>
						<DialogDescription>
							{new Intl.ListFormat("en").format(names)} will lose the limits
							from v1, so more members may be able to use them. You can set new
							ones under Server Settings &gt; Integrations on Discord, but you
							can't sync the old ones later.
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="secondary" disabled={isSkipping}>
								Cancel
							</Button>
						</DialogClose>
						<Button
							variant="destructive"
							disabled={isSkipping}
							aria-busy={isSkipping}
							onClick={() => void startFromScratch()}
						>
							Start from scratch
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</section>
	);
}

/**
 * How far a sync is: a bar, the command being set, and how many are done.
 */
function SyncProgress({
	progress
}: {
	/** Null until Discord's answer is checked and the commands are known. */
	readonly progress: Extract<SyncUpdate, { done: number }> | null;
}) {
	const amount = progress?.total ? progress.done / progress.total : 0;

	return (
		<section
			aria-labelledby="sync-progress"
			className="mb-7 animate-in rounded-[10px] bg-card px-6 py-5 duration-200 fade-in"
		>
			<h2 id="sync-progress" className="text-[22px] font-semibold tracking-[-0.01em]">
				Syncing your command permissions
			</h2>
			<div
				role="progressbar"
				aria-labelledby="sync-progress"
				aria-valuemin={0}
				aria-valuemax={progress?.total}
				aria-valuenow={progress?.done}
				className="mt-4 h-2 overflow-hidden rounded-full bg-secondary"
			>
				{/* It starts a little in, so there's a bar to see before the first command is done. */}
				<div
					style={{ width: `${Math.max(4, amount * 100)}%` }}
					className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out-quint"
				/>
			</div>
			<p className="mt-3 flex justify-between gap-4 text-base text-muted-foreground">
				<span>
					{!progress
						? "Checking with Discord…"
						: progress.command === null
							? "Unlocking Repaint…"
							: `Setting ${commandLabel(progress.command)}…`}
				</span>
				{progress?.total ? (
					<span className="tabular-nums">
						{progress.done} of {progress.total}
					</span>
				) : null}
			</p>
		</section>
	);
}

/**
 * A command's name as members see it. "Report Message" is in a message's menu, not a slash command.
 */
function commandLabel(name: string): string {
	return name === "Report Message" ? name : `/${name}`;
}
