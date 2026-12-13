import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { TIERS } from "@repaint/config/tiers";

import { Card, Notice, PageHeading, UnlockChanges } from "@/components/Panel";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { cn } from "@/lib/Utils";
import { lookUpServer, revokeGrant, setServerTier, type Grant } from "@/server/Tools";

export const Route = createFileRoute("/_app/servers")({
	validateSearch: (search: Record<string, unknown>): { guild?: string } => ({
		guild:
			typeof search.guild === "string" && /^\d{17,20}$/.test(search.guild)
				? search.guild
				: undefined
	}),
	loaderDeps: ({ search }) => ({ guild: search.guild }),
	loader: ({ deps }) => (deps.guild ? lookUpServer({ data: { guildId: deps.guild } }) : null),
	component: Servers
});

/**
 * Looks up a server's tier and changes it.
 *
 * @returns The page.
 */
function Servers(): ReactNode {
	const { guild } = Route.useSearch();
	const server = Route.useLoaderData();
	const navigate = useNavigate();
	const [guildId, setGuildId] = useState(guild ?? "");

	function lookUp(event: FormEvent): void {
		event.preventDefault();
		if (/^\d{17,20}$/.test(guildId.trim()))
			void navigate({ to: "/servers", search: { guild: guildId.trim() } });
	}

	return (
		<>
			<PageHeading title="Servers">
				Look up a server's plan and change it. A change reaches the bot right away.
			</PageHeading>
			<form onSubmit={lookUp} className="mb-6 flex max-w-xl gap-2">
				<label htmlFor="guild" className="sr-only">
					Server ID
				</label>
				<Input
					id="guild"
					inputMode="numeric"
					placeholder="Server ID"
					value={guildId}
					onChange={event => setGuildId(event.target.value.replace(/\D/g, ""))}
					className="h-11 text-base"
				/>
				<Button type="submit" size="lg" disabled={!/^\d{17,20}$/.test(guildId.trim())}>
					<Search />
					Look up
				</Button>
			</form>
			{guild && server ? <ServerDetails guildId={guild} server={server} /> : null}
		</>
	);
}

/**
 * A server's plan, its grants, and the form to change it.
 *
 * @param props The server.
 * @returns The details.
 */
function ServerDetails({
	guildId,
	server
}: {
	readonly guildId: string;
	readonly server: {
		readonly tier: string;
		readonly hasConfig: boolean;
		readonly grants: Grant[];
	};
}): ReactNode {
	const { signed } = Route.useRouteContext();

	return (
		<div className="grid gap-4 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)]">
			<div className="grid content-start gap-4">
				<Card>
					<p className="text-[14px] font-bold tracking-[0.05em] text-subtle uppercase">
						Plan
					</p>
					<p className="mt-1 text-3xl font-bold">{server.tier}</p>
					<p className="mt-1 break-all text-[15px] text-muted-foreground">
						{guildId}
						{server.hasConfig ? "" : ", with no saved settings"}
					</p>
				</Card>
				{signed.canWrite ? (
					<SetTier guildId={guildId} csrfToken={signed.csrfToken} />
				) : (
					<UnlockChanges csrfToken={signed.csrfToken} />
				)}
			</div>
			<Card className="min-w-0">
				<h2 className="mb-3 text-lg font-semibold">Grants</h2>
				{server.grants.length ? (
					<ul className="grid gap-2">
						{server.grants.map(grant => (
							<GrantRow
								key={grant.id}
								guildId={guildId}
								grant={grant}
								canRevoke={signed.canWrite}
								csrfToken={signed.csrfToken}
							/>
						))}
					</ul>
				) : (
					<p className="text-muted-foreground">This server has never had a plan.</p>
				)}
			</Card>
		</div>
	);
}

/**
 * The form that sets a server's plan, replacing its grants.
 *
 * @param props The server, and the session's token.
 * @returns The form.
 */
function SetTier({
	guildId,
	csrfToken
}: {
	readonly guildId: string;
	readonly csrfToken: string;
}): ReactNode {
	const router = useRouter();
	const [tier, setTier] = useState<number>(TIERS[1]?.id ?? TIERS[0].id);
	const [days, setDays] = useState("");
	const [note, setNote] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [isSaving, setSaving] = useState(false);

	async function save(event: FormEvent): Promise<void> {
		event.preventDefault();
		setSaving(true);
		setError(null);

		try {
			await setServerTier({
				data: { guildId, tier, days: days ? Number(days) : null, note, csrfToken }
			});
			setDays("");
			setNote("");
			await router.invalidate();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : "That didn't save.");
		} finally {
			setSaving(false);
		}
	}

	return (
		<Card>
			<form onSubmit={event => void save(event)} className="grid gap-3">
				<h2 className="text-lg font-semibold">Set the plan</h2>
				<p className="text-[15px] text-muted-foreground">
					Replaces every active grant with this one.
				</p>
				<fieldset className="grid grid-cols-2 gap-2">
					<legend className="sr-only">Plan</legend>
					{TIERS.map(entry => (
						<label
							key={entry.id}
							className={cn(
								"flex h-11 cursor-pointer items-center justify-center rounded-[10px] font-semibold transition-colors",
								tier === entry.id
									? "bg-primary text-white"
									: "bg-secondary hover:bg-control-hover"
							)}
						>
							<input
								type="radio"
								name="tier"
								value={entry.id}
								checked={tier === entry.id}
								onChange={() => setTier(entry.id)}
								className="sr-only"
							/>
							{entry.name}
						</label>
					))}
				</fieldset>
				<label className="grid gap-1.5 text-[15px] font-semibold">
					Days it lasts
					<Input
						inputMode="numeric"
						placeholder="Leave empty for permanent"
						value={days}
						onChange={event =>
							setDays(event.target.value.replace(/\D/g, "").slice(0, 4))
						}
						disabled={tier === TIERS[0].id}
						className="h-11 text-base font-normal"
					/>
				</label>
				<label className="grid gap-1.5 text-[15px] font-semibold">
					Note
					<Input
						placeholder="Why, for the record"
						maxLength={500}
						value={note}
						onChange={event => setNote(event.target.value)}
						className="h-11 text-base font-normal"
					/>
				</label>
				{error ? <Notice>{error}</Notice> : null}
				<Button type="submit" size="lg" disabled={isSaving}>
					{isSaving ? "Saving…" : "Set the plan"}
				</Button>
			</form>
		</Card>
	);
}

/**
 * One grant in the server's history.
 *
 * @param props The grant, and whether it can be revoked.
 * @returns The row.
 */
function GrantRow({
	guildId,
	grant,
	canRevoke,
	csrfToken
}: {
	readonly guildId: string;
	readonly grant: Grant;
	readonly canRevoke: boolean;
	readonly csrfToken: string;
}): ReactNode {
	const router = useRouter();
	const [isRevoking, setRevoking] = useState(false);
	const status = grant.isActive ? "Active" : grant.revokedAt ? "Revoked" : "Expired";

	return (
		<li className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[10px] bg-background/60 px-4 py-3">
			<div className="min-w-0 flex-1">
				<p className="font-semibold">
					{grant.tier}{" "}
					<span
						className={cn(
							"ml-1 rounded-full px-2 py-0.5 text-[13px]",
							grant.isActive
								? "bg-success/15 text-success"
								: "bg-secondary text-subtle"
						)}
					>
						{status}
					</span>
				</p>
				<p className="text-[14px] text-muted-foreground">
					{grant.source === "Key" ? "From a key" : "Set by a developer"} on{" "}
					{new Date(grant.createdAt).toLocaleDateString(undefined, {
						dateStyle: "medium"
					})}
					{grant.expiresAt
						? `, until ${new Date(grant.expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" })}`
						: ", permanent"}
				</p>
				{grant.note ? (
					<p className="text-[14px] break-words text-subtle">{grant.note}</p>
				) : null}
			</div>
			{grant.isActive && canRevoke ? (
				<Button
					variant="secondary"
					size="sm"
					disabled={isRevoking}
					onClick={async () => {
						if (!window.confirm(`Revoke this ${grant.tier} grant?`)) return;

						setRevoking(true);
						await revokeGrant({
							data: { guildId, grantId: grant.id, csrfToken }
						}).finally(() => setRevoking(false));
						await router.invalidate();
					}}
				>
					Revoke
				</Button>
			) : null}
		</li>
	);
}
