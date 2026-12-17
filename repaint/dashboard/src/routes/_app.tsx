import {
	Outlet,
	createFileRoute,
	redirect,
	useLocation,
	useMatch,
	useParams
} from "@tanstack/react-router";
import { PaintRoller } from "@/components/Paint";
import { TopBar } from "@/components/Shell";
import { rememberReturnPath, loadServers } from "@/server/Auth";

/**
 * Every signed-in page. A server's pages get the top bar; signed-out visitors go to the login page.
 */
export const Route = createFileRoute("/_app")({
	loader: async ({ location }) => {
		const data = await loadServers();

		if (!data) {
			// A moderator's link brings them back to the moderation dashboard after logging in.
			const path = location.pathname.replace(/\/$/, "");

			if (/^\/moderation(?:\/\d{17,20})?$/.test(path))
				await rememberReturnPath({ data: path });

			throw redirect({ to: "/login" });
		}

		return data;
	},
	staleTime: 5 * 60_000,
	component: SignedInLayout
});

function SignedInLayout() {
	const data = Route.useLoaderData();
	const { guildId } = useParams({ strict: false });
	const current = data.servers.find(server => server.id === guildId) ?? null;
	const isModeration = useLocation({
		select: location => location.pathname.startsWith("/moderation")
	});

	const isLocked = useMatch({
		from: "/_app/$guildId",
		shouldThrow: false,
		select: match => Boolean(match.loaderData?.lockedCommands)
	});

	// The server list has the old dashboard's frame of its own; the top bar is for a server's pages.
	// The roller sits outside the page, so it's there on both sides of the server opening.
	return (
		<>
			{guildId ? (
				<TopBar
					signedIn={data}
					servers={data.servers}
					current={current}
					isModeration={isModeration}
					isLocked={isLocked ?? false}
				/>
			) : null}
			<Outlet />
			<PaintRoller />
		</>
	);
}
