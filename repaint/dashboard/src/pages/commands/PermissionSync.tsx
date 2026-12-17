import { useServerFn } from "@tanstack/react-start";
import { LockKeyhole, RefreshCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { SLOW_SPIN } from "@/components/Shell";
import { Button } from "@/components/ui/Button";
import type { Workspace } from "@/lib/Types";
import { cn } from "@/lib/Utils";
import { beginPermissionSync } from "@/server/PermissionSync";

/**
 * What a server from v1 sees until its command permissions are synced: why Repaint is locked, what
 * syncing does, and the button that starts it.
 */
export function PermissionSync({
	workspace,
	commands
}: {
	readonly workspace: Workspace;
	/** The commands whose permissions are waiting. */
	readonly commands: readonly string[];
}) {
	const begin = useServerFn(beginPermissionSync);
	const [isStarting, setStarting] = useState(false);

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
				Repaint is locked until you sync your command permissions
			</h2>
			<div className="mt-1.5 grid max-w-[68ch] gap-3 text-base text-muted-foreground">
				<p>
					Your settings already moved over from v1. Your server also chose who can
					use some commands, and Discord only lets a member set that again. Until
					then, every command and feature stays off, so nobody can use a command they
					shouldn't.
				</p>
				<ul aria-label="Commands to sync" className="flex flex-wrap gap-1.5">
					{commands.map(name => (
						<li
							key={name}
							className="rounded-[6px] bg-secondary px-2.5 py-1 text-[15px] font-medium text-foreground"
						>
							{name === "Report Message" ? name : `/${name}`}
						</li>
					))}
				</ul>
				<p>
					Discord will ask you to let Repaint update command permissions. You need
					the Manage Server and Manage Roles permissions, and Repaint uses this
					access once, without keeping it.
				</p>
			</div>
			<Button
				size="lg"
				disabled={isStarting}
				aria-busy={isStarting}
				onClick={() => void start()}
				className="mt-5 max-w-full whitespace-normal max-sm:h-auto max-sm:py-2.5"
			>
				<RefreshCw aria-hidden="true" className={cn(isStarting && SLOW_SPIN)} />
				Sync Command Permissions from v1
			</Button>
		</section>
	);
}
