import { useEffect, useState, type ReactNode } from "react";
import { Link, getRouteApi, useNavigate, useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { ChevronRight, LogOut, Plus, Search, Wrench } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/Utils";
import { Reveal } from "@/components/message-editor/Parts";
import { PaintDrips, PaintLoader } from "@/components/Paint";
import { useReturnFromDashboard } from "@/components/Shell";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/Avatar";
import { Switch } from "@/components/ui/Switch";
import type { Server } from "@/lib/Types";
import { changeDeveloperMode, logout } from "@/server/Auth";

/**
 * A server's icon as a circle, or its initials where it has none.
 */
export function ServerIcon({
	name,
	iconUrl,
	className
}: {
	readonly name: string;
	readonly iconUrl: string | null;
	readonly className?: string;
}) {
	const initials = name
		.split(/\s+/)
		.map(word => word[0] ?? "")
		.join("")
		.slice(0, 2);

	return iconUrl ? (
		<img src={iconUrl} alt="" className={cn("size-8 rounded-full object-cover", className)} />
	) : (
		<span
			aria-hidden="true"
			className={cn(
				"grid size-8 place-items-center rounded-full bg-gradient-to-br from-primary to-deep text-sm font-bold text-white",
				className
			)}
		>
			{initials}
		</span>
	);
}

/**
 * The frame the login page and the server list share, as the old dashboard had it: Repaint's logo
 * and name over one centred panel. The bottom padding matches the logo's height and margin, so the
 * panel itself sits at the centre rather than the two together.
 */
export function ServerFrame({
	label,
	busy = false,
	children,
	className
}: {
	/** What the panel holds, for screen readers. */
	readonly label: string;
	readonly busy?: boolean;
	readonly children: ReactNode;
	readonly className?: string;
}) {
	return (
		<main className="relative isolate flex min-h-dvh flex-col overflow-hidden items-center justify-center bg-background px-5 pt-12 pb-[156px] max-sm:px-4 max-sm:py-8">
			<PaintDrips className="-z-10" />
			<header className="mb-10 flex items-center gap-3.5 drop-shadow-[0_4px_10px_rgb(0_0_0/0.45)] max-sm:mb-7">
				<img
					src="/branding/repaint.png"
					width="68"
					height="68"
					alt=""
					className="object-contain"
				/>
				<h1 className="text-[36px] font-semibold tracking-[-0.04em]">Repaint</h1>
			</header>
			<section
				aria-label={label}
				aria-busy={busy}
				className={cn(
					"h-[min(600px,calc(100dvh-268px))] w-[min(100%,520px)] shrink-0 overflow-hidden rounded-[14px] bg-card shadow-[0_0_0_1px_rgb(255_255_255/0.06),0_12px_32px_rgb(0_0_0/0.55)] max-sm:h-[min(660px,calc(100dvh-138px))]",
					className
				)}
			>
				{children}
			</section>
		</main>
	);
}

/**
 * The old dashboard's reveal: the loader holds for a moment while fonts settle, then slides away
 * as the content slides in. While a server loads, the content steps aside for the loader again.
 */
export function ServerListReveal({
	opening,
	children
}: {
	readonly opening: boolean;
	readonly children: ReactNode;
}) {
	const [isReady, setReady] = useState(false);
	// Back from a dashboard, the roller runs the other way: off to the right, the list in from the left.
	const isReturning = useReturnFromDashboard();

	useEffect(() => {
		let cancelled = false;
		const timer = window.setTimeout(() => {
			void document.fonts.ready.then(() => {
				if (!cancelled) setReady(true);
			});
		}, 180);

		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, []);

	const ease = "ease-[cubic-bezier(.22,.61,.36,1)]";

	return (
		<div className="relative h-full overflow-hidden" aria-busy={!isReady || opening}>
			<PaintLoader
				label="Loading your servers"
				aria-hidden={isReady}
				className={cn(
					"absolute inset-0 transition-[translate,opacity] duration-[480ms]",
					ease,
					isReady && (isReturning ? "translate-x-full" : "-translate-x-full"),
					isReady && "opacity-0"
				)}
			/>
			{opening ? (
				<PaintLoader
					label="Opening your server"
					className="absolute inset-0 animate-in delay-[400ms] duration-[260ms] fade-in fill-mode-backwards slide-in-from-right-6"
				/>
			) : null}
			<div
				inert={!isReady || opening}
				className={cn(
					"absolute inset-0 flex flex-col transition-[translate,opacity] duration-[480ms]",
					ease,
					!isReady && (isReturning ? "-translate-x-full" : "translate-x-full"),
					!isReady && "opacity-0",
					opening && "-translate-x-6 opacity-0 delay-[400ms] duration-[260ms]"
				)}
			>
				{children}
			</div>
		</div>
	);
}

const signedIn = getRouteApi("/_app");

/**
 * Which dashboard the picker opens servers in.
 */
export type ServerArea = "settings" | "moderation";

/**
 * The servers the user can open, in the old dashboard's frame, with the account at the top.
 * For settings, it also lists servers to add Repaint to; for moderation, only the servers the user
 * can moderate.
 */
export function ServerPicker({ area }: { readonly area: ServerArea }) {
	const data = signedIn.useLoaderData();
	const router = useRouter();
	const [opening, setOpening] = useState<string | null>(null);
	const [search, setSearch] = useState("");
	const isDeveloping = area === "settings" && data.developerMode.isOn;
	const query = isDeveloping ? search.trim().toLowerCase() : "";
	const servers = data.servers.filter(
		({ id, name }) => id.includes(query) || name.toLowerCase().includes(query)
	);
	const installed = servers.filter(server => server.installed && !server.isDeveloperOnly);
	const groups =
		area === "settings"
			? [
					{ label: "Your servers", servers: installed },
					{
						label: "Add Repaint",
						servers: servers.filter(server => !server.installed)
					},
					{
						label: "Every other server",
						servers: servers.filter(server => server.isDeveloperOnly)
					}
				]
			: [{ label: "Servers you can moderate", servers: installed }];

	return (
		<ServerFrame label="Servers" busy={opening !== null}>
			<ServerListReveal opening={opening !== null}>
				<Account />
				{area === "settings" && data.developerMode.isDeveloper ? (
					<DeveloperMode search={search} onSearch={setSearch} />
				) : null}
				<nav
					aria-label="Servers"
					className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pt-1.5 pb-3.5"
				>
					{groups.map(group =>
						group.servers.length ? (
							<section
								key={group.label}
								aria-label={group.label}
								className="duration-200 animate-in fade-in [&+&]:mt-3.5"
							>
								<h2 className="flex items-center gap-2 px-2.5 pt-3 pb-2 text-[13px] font-bold tracking-[0.06em] text-subtle uppercase">
									{group.label}
									<span className="font-medium tracking-normal">
										{group.servers.length}
									</span>
								</h2>
								<div className="grid gap-0.5">
									{group.servers.map(server => (
										<ServerRow
											key={server.id}
											server={server}
											applicationId={data.applicationId}
											area={area}
											onOpen={open}
										/>
									))}
								</div>
							</section>
						) : null
					)}
					{!groups.some(group => group.servers.length) ? (
						<p className="px-4 py-8 text-center text-muted-foreground">
							{query
								? "No server has that name or ID."
								: area === "settings"
									? "You don't manage any servers yet. Servers where you have the Manage Server permission show up here."
									: "You can't moderate any servers with Repaint yet. A server's admins choose who can open its moderation dashboard."}
						</p>
					) : null}
				</nav>
			</ServerListReveal>
		</ServerFrame>
	);

	/**
	 * Opens a server as the old dashboard did: its pages load behind the loader, then the panel
	 * lifts away and the server's pages take over, with no second loading screen.
	 */
	async function open(guildId: string, isModeration: boolean) {
		if (opening) return;
		setOpening(guildId);

		const destination = isModeration
			? ({ to: "/moderation/$guildId", params: { guildId } } as const)
			: ({ to: "/$guildId", params: { guildId } } as const);

		// A quick load goes straight to the roller. A slower one shows the loader after 400 ms, and
		// lets it finish fading in, so the roller never starts on the list and loader half-crossed.
		// A failed load isn't thrown by the preload; the server's own error page shows it.
		const started = performance.now();
		await router.preloadRoute(destination);
		const elapsed = performance.now() - started;
		if (elapsed > 400 && elapsed < 660)
			await new Promise(resolve => setTimeout(resolve, 660 - elapsed));
		await router.navigate({ ...destination, viewTransition: { types: ["paint-roll"] } });
	}
}

/**
 * The signed-in user, and logging out.
 */
function Account() {
	const data = signedIn.useLoaderData();
	const signOut = useServerFn(logout);
	const navigate = useNavigate();
	const [isPending, setPending] = useState(false);

	return (
		<div className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-3.5 pl-5">
			<Avatar className="size-10">
				{data.user.avatarUrl ? <AvatarImage src={data.user.avatarUrl} alt="" /> : null}
				<AvatarFallback>{data.user.displayName.slice(0, 1)}</AvatarFallback>
			</Avatar>
			<span className="flex min-w-0 flex-1 flex-col leading-tight">
				<strong className="truncate text-[16.5px] font-semibold">
					{data.user.displayName}
				</strong>
				<span className="truncate text-sm text-subtle">@{data.user.username}</span>
			</span>
			<button
				type="button"
				disabled={isPending}
				className="inline-flex min-h-10 items-center gap-2 rounded-lg px-3 text-[15px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-50"
				onClick={async () => {
					setPending(true);

					try {
						await signOut({ data: { csrfToken: data.csrfToken } });
						await navigate({ to: "/login" });
					} catch {
						toast.error("Couldn't log out. Try again.");
						setPending(false);
					}
				}}
			>
				<LogOut className="size-[17px]" />
				{isPending ? "Logging out…" : "Log out"}
			</button>
		</div>
	);
}

/**
 * Developer mode, for Repaint's own developers: the switch, and a search over every server while
 * it's on.
 */
function DeveloperMode({
	search,
	onSearch
}: {
	readonly search: string;
	readonly onSearch: (search: string) => void;
}) {
	const { csrfToken, developerMode } = signedIn.useLoaderData();
	const router = useRouter();
	const change = useServerFn(changeDeveloperMode);
	const [isPending, setPending] = useState(false);

	return (
		<div className="shrink-0 border-b border-border px-5 py-3">
			<label className="flex min-h-11 items-center gap-3">
				<Wrench
					aria-hidden="true"
					className={cn(
						"size-[18px] shrink-0 transition-colors duration-200",
						developerMode.isOn ? "text-warning" : "text-subtle"
					)}
				/>
				<span className="flex min-w-0 flex-1 flex-col leading-tight">
					<span className="text-[16px] font-semibold">Developer mode</span>
					<span className="text-sm text-subtle">
						Opens any server's settings. Turns off after 4 hours.
					</span>
				</span>
				<Switch
					checked={developerMode.isOn}
					disabled={isPending}
					aria-label="Developer mode"
					onCheckedChange={async isOn => {
						setPending(true);

						try {
							await change({ data: { csrfToken, isOn } });
							await router.invalidate();
							onSearch("");
						} catch (error) {
							toast.error("Couldn't change developer mode", {
								description:
									error instanceof Error ? error.message : undefined
							});
						} finally {
							setPending(false);
						}
					}}
				/>
			</label>
			<Reveal isOpen={developerMode.isOn}>
				<label className="mt-2 mb-1 flex h-11 items-center gap-2 rounded-[8px] bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
					<Search aria-hidden="true" className="size-4 shrink-0 text-subtle" />
					<input
						type="search"
						aria-label="Search servers"
						placeholder="Server name or ID"
						value={search}
						className="min-w-0 flex-1 bg-transparent text-[15.5px] outline-none placeholder:text-subtle"
						onChange={event => onSearch(event.target.value)}
					/>
				</label>
			</Reveal>
		</div>
	);
}

/**
 * One server: opens it, says why it can't be opened, or adds Repaint to it.
 */
function ServerRow({
	server,
	applicationId,
	area,
	onOpen
}: {
	readonly server: Server;
	readonly applicationId: string;
	readonly area: ServerArea;
	readonly onOpen: (guildId: string, isModeration: boolean) => void;
}) {
	// Moderation access alone opens the moderation dashboard, from either list.
	const isModeration = area === "moderation" || !server.canEditSettings;
	const identity = (status?: string): ReactNode => (
		<>
			<ServerIcon
				name={server.name}
				iconUrl={server.iconUrl}
				className={cn(
					"size-11 text-base transition-[opacity,filter] duration-150",
					!server.installed &&
						"opacity-60 grayscale group-hover:opacity-100 group-hover:grayscale-0"
				)}
			/>
			<span className="flex min-w-0 flex-1 flex-col leading-tight">
				<span
					title={server.name}
					className={cn(
						"truncate text-[17px] font-medium",
						!server.installed &&
							"text-muted-foreground group-hover:text-foreground"
					)}
				>
					{server.name}
				</span>
				{status ? <small className="mt-0.5 text-sm text-subtle">{status}</small> : null}
			</span>
		</>
	);
	const row =
		"group flex min-h-[64px] w-full items-center gap-3.5 rounded-[10px] px-2.5 py-2.5 text-left";

	if (!server.installed)
		return (
			<a
				className={cn(row, "transition-colors hover:bg-secondary")}
				href={`https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot%20applications.commands&guild_id=${server.id}&disable_guild_select=true`}
				target="_blank"
				rel="noopener noreferrer"
				aria-label={`Add Repaint to ${server.name}`}
			>
				{identity()}
				<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-secondary py-1.5 pr-3 pl-2 text-sm font-semibold transition-colors group-hover:bg-primary group-hover:text-white">
					<Plus className="size-4" />
					Add
				</span>
			</a>
		);

	if (!server.available)
		return (
			<div className={cn(row, "opacity-55")} aria-disabled="true">
				{identity("Repaint is offline")}
			</div>
		);

	return (
		<Link
			className={cn(row, "transition-colors hover:bg-secondary")}
			to={isModeration ? "/moderation/$guildId" : "/$guildId"}
			params={{ guildId: server.id }}
			onClick={event => {
				// A new tab or window opens normally; here, the panel animates away first.
				if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0)
					return;

				event.preventDefault();
				onOpen(server.id, isModeration);
			}}
		>
			{identity(
				area === "settings" && isModeration ? "Moderation dashboard only" : undefined
			)}
			<ChevronRight className="size-[18px] shrink-0 text-subtle transition-[color,translate] duration-150 group-hover:translate-x-0.5 group-hover:text-foreground" />
		</Link>
	);
}
