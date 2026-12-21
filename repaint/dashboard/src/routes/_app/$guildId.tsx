import { Navigate, Outlet, createFileRoute, getRouteApi, useParams } from "@tanstack/react-router";
import { Wrench } from "lucide-react";
import { SaveBar, ModerationLink } from "@/components/settings/Layout";
import {
	PageView,
	SettingsNavigation,
	SidebarColumn,
	SidebarPills,
	useDashboardEntrance
} from "@/components/Shell";
import { cn } from "@/lib/Utils";
import { DraftProvider } from "@/lib/Draft";
import { findPage } from "@/lib/Pages";
import { Welcome } from "@/pages/Welcome";
import { loadWorkspace } from "@/server/Settings";

/**
 * A server's settings: the sidebar, the open page, and the save bar.
 */
export const Route = createFileRoute("/_app/$guildId")({
	loader: ({ params }) => loadWorkspace({ data: { guildId: params.guildId } }),
	component: ServerLayout
});

const signedIn = getRouteApi("/_app");

function ServerLayout() {
	const workspace = Route.useLoaderData();
	const entrance = useDashboardEntrance("settings");
	const { page, _splat } = useParams({ strict: false });
	const isLocked = workspace.lockedCommands !== null;
	const server = signedIn.useLoaderData({
		select: data => data.servers.find(({ id }) => id === workspace.server.id)
	});

	return (
		<>
			{server ? <Welcome key={server.id} server={server} isLocked={isLocked} /> : null}
			{/* A new key per server and save revision starts the draft afresh. */}
			<DraftProvider
				key={`${workspace.server.id}:${workspace.revision}`}
				workspace={workspace}
			>
				<div className="grid min-h-[calc(100dvh-63px)] grid-cols-[max(304px,calc((100%-1320px)/2+304px))_minmax(0,1fr)] max-md:grid-cols-1">
					<SidebarColumn
						title={(page && findPage(page)?.title) ?? "Home"}
						className={entrance.sidebar}
					>
						<SidebarPills
							server={{
								id: workspace.server.id,
								csrfToken: workspace.csrfToken
							}}
							isLocked={isLocked}
						/>
						<SettingsNavigation
							guildId={workspace.server.id}
							isLocked={isLocked}
						/>
						{isLocked ? null : (
							<ModerationLink page="overview" className="mx-3 mt-5">
								Open moderation dashboard
							</ModerationLink>
						)}
					</SidebarColumn>
					<main
						className={cn(
							"w-full max-w-[1060px] px-4 pt-[22px] pb-28 sm:px-8",
							entrance.page
						)}
					>
						{workspace.isDeveloper ? (
							<p
								role="status"
								className="mb-6 flex items-center gap-3 rounded-[10px] bg-warning/10 px-5 py-3.5 text-[15.5px]"
							>
								<Wrench
									aria-hidden="true"
									className="size-[18px] shrink-0 text-warning"
								/>
								Developer mode is on. Your own permissions in this server
								aren't checked, and saving changes it for real.
							</p>
						) : null}
						{/* A locked server only has the Commands page, whatever address was opened. */}
						{isLocked && (page !== "commands" || _splat) ? (
							<Navigate
								to="/$guildId/$page"
								params={{ guildId: workspace.server.id, page: "commands" }}
								replace
							/>
						) : (
							<PageView />
						)}
						{/* Only an unknown page's not-found shows here; the routes draw nothing. */}
						<Outlet />
					</main>
				</div>
				<SaveBar />
			</DraftProvider>
		</>
	);
}
