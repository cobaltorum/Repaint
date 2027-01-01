import { Outlet, createFileRoute, useParams } from "@tanstack/react-router";
import { Wrench } from "lucide-react";
import { SaveBar, ModerationLink } from "@/components/settings/Layout";
import {
	PageView,
	SettingsNavigation,
	SidebarColumn,
	SidebarPills,
	useDashboardCrossing
} from "@/components/Shell";
import { DraftProvider } from "@/lib/Draft";
import { findPage } from "@/lib/Pages";
import { loadWorkspace } from "@/server/Settings";

/**
 * A server's settings: the sidebar, the open page, and the save bar.
 */
export const Route = createFileRoute("/_app/$guildId")({
	loader: ({ params }) => loadWorkspace({ data: { guildId: params.guildId } }),
	component: ServerLayout
});

function ServerLayout() {
	const workspace = Route.useLoaderData();
	const isCrossing = useDashboardCrossing("settings");
	const { page } = useParams({ strict: false });

	return (
		<>
			{/* A new key per server and save revision starts the draft afresh. */}
			<DraftProvider
				key={`${workspace.server.id}:${workspace.revision}`}
				workspace={workspace}
			>
				<div className="grid min-h-[calc(100dvh-63px)] grid-cols-[minmax(0,1fr)] lg:grid-cols-[max(344px,calc((100%-1400px)/2+344px))_minmax(0,1fr)]">
					<SidebarColumn title={(page && findPage(page)?.title) ?? "Home"}>
						<SidebarPills
							server={{
								id: workspace.server.id,
								csrfToken: workspace.csrfToken
							}}
						/>
						<SettingsNavigation guildId={workspace.server.id} />
						<ModerationLink page="overview" className="mx-3 mt-5">
							Open moderation dashboard
						</ModerationLink>
					</SidebarColumn>
					<main className="w-full max-w-[1060px] px-4 pt-8 pb-28 max-lg:pt-6 max-lg:pb-44 sm:px-8">
						{workspace.isDeveloper ? (
							<p
								role="status"
								className="mb-6 flex items-center gap-3 rounded-lg bg-warning/10 px-5 py-3.5 text-[15.5px]"
							>
								<Wrench
									aria-hidden="true"
									className="size-[18px] shrink-0 text-warning"
								/>
								Developer mode is on. Your own permissions in this server
								aren't checked, and saving changes it for real.
							</p>
						) : null}
						<PageView isStill={isCrossing} />
						{/* Only an unknown page's not-found shows here; the routes draw nothing. */}
						<Outlet />
					</main>
				</div>
				<SaveBar />
			</DraftProvider>
		</>
	);
}
