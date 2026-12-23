import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import {
	TIERS,
	TIER_LIMITS,
	formatBytes,
	hasLimitCeiling,
	isTierId,
	isTierLimitKey,
	limitCeiling,
	tierLimit,
	type TierLimitKey
} from "@repaint/config/tiers";

import {
	Card,
	Confirm,
	Hint,
	Notice,
	PageHeading,
	Segmented,
	UnlockChanges
} from "@/components/Panel";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue
} from "@/components/ui/Select";
import { cn } from "@/lib/Utils";
import {
	lookUpServer,
	revokeGrant,
	revokeLimitOverride,
	setLimitOverride,
	setServerTier,
	type Grant,
	type Override
} from "@/server/Tools";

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
			<p className="mb-2 max-w-xl text-[15px] text-muted-foreground">
				Paste a server's ID. In Discord, turn on Developer Mode in Advanced settings,
				then right-click the server and pick Copy Server ID.
			</p>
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
			{guild && server ? (
				<div
					key={guild}
					className="animate-in duration-300 ease-out-quint fade-in slide-in-from-bottom-2"
				>
					<ServerDetails guildId={guild} server={server} />
				</div>
			) : null}
		</>
	);
}

/** The server's two parts, switched between so neither pushes the other down the page. */
type Part = "plan" | "limits";

/** What each kind of limit is called in the table. */
const LIMIT_GROUPS: Record<(typeof TIER_LIMITS)[TierLimitKey]["kind"], string> = {
	config: "Configuration",
	setting: "Per member and per minute",
	record: "Records",
	storage: "Storage",
	retention: "How long it's kept",
	budget: "AI usage"
};

/**
 * A server's plan and limits, with the forms that change them.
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
		readonly tierId: number;
		readonly hasConfig: boolean;
		readonly grants: Grant[];
		readonly overrides: Override[];
	};
}): ReactNode {
	const { signed } = Route.useRouteContext();
	const tierId = isTierId(server.tierId) ? server.tierId : TIERS[0].id;
	const [part, setPart] = useState<Part>("plan");
	const [limitKey, setLimitKey] = useState<TierLimitKey>(
		Object.keys(TIER_LIMITS)[0] as TierLimitKey
	);
	const activeGrants = server.grants.filter(grant => grant.isActive).length;
	const activeRaises = server.overrides.filter(override => override.isActive).length;

	return (
		<div className="grid gap-5">
			<header className="flex flex-wrap items-end gap-x-8 gap-y-4 rounded-[14px] bg-card px-5 py-5 sm:px-6">
				<div className="min-w-0">
					<p className="text-[15px] text-subtle">On the plan</p>
					<p className="text-4xl font-bold tracking-tight">{server.tier}</p>
				</div>
				<dl className="flex flex-wrap gap-2">
					<Fact label="Server ID">
						<span className="font-mono">{guildId}</span>
					</Fact>
					<Fact label="Settings">
						{server.hasConfig ? "Saved" : "None saved yet"}
					</Fact>
					<Fact label="Active grants">{activeGrants}</Fact>
					<Fact label="Raised limits">{activeRaises}</Fact>
				</dl>
			</header>
			<Segmented
				label="Part of the server"
				value={part}
				onChange={setPart}
				options={[
					{ value: "plan", label: "Plan" },
					{
						value: "limits",
						label: `Limits${activeRaises ? ` (${activeRaises} raised)` : ""}`
					}
				]}
			/>
			<div
				key={part}
				className={cn(
					"grid animate-in items-start gap-5 duration-[215ms] ease-[cubic-bezier(.16,1,.3,1)] fade-in lg:grid-cols-[minmax(0,400px)_minmax(0,1fr)]",
					part === "limits" ? "slide-in-from-right-4" : "slide-in-from-left-4"
				)}
			>
				{/* The form stays in view while the list beside it scrolls. */}
				<div className="grid gap-4 lg:sticky lg:top-24">
					{!signed.canWrite ? (
						<UnlockChanges csrfToken={signed.csrfToken} />
					) : part === "plan" ? (
						<SetTier guildId={guildId} csrfToken={signed.csrfToken} />
					) : (
						<RaiseLimit
							guildId={guildId}
							tierId={tierId}
							overrides={server.overrides}
							limitKey={limitKey}
							onLimitKeyChange={setLimitKey}
							csrfToken={signed.csrfToken}
						/>
					)}
				</div>
				{part === "plan" ? (
					<Card className="min-w-0">
						<h2 className="text-lg font-semibold">Grants</h2>
						<p className="mb-3 text-[15px] text-muted-foreground">
							Every plan this server has had, newest first.
						</p>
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
							<Empty>
								This server has never had a plan, so it's on {TIERS[0].name}
								.
							</Empty>
						)}
					</Card>
				) : (
					<div className="grid min-w-0 gap-4">
						{server.overrides.length ? (
							<Card className="min-w-0">
								<h2 className="text-lg font-semibold">Raises</h2>
								<p className="mb-3 text-[15px] text-muted-foreground">
									Every raise set for this server, newest first.
								</p>
								<ul className="grid gap-2">
									{server.overrides.map(override => (
										<OverrideRow
											key={override.id}
											guildId={guildId}
											tierId={tierId}
											override={override}
											canRevoke={signed.canWrite}
											csrfToken={signed.csrfToken}
										/>
									))}
								</ul>
							</Card>
						) : null}
						<LimitTable
							tierId={tierId}
							overrides={server.overrides}
							selected={limitKey}
							onSelect={signed.canWrite ? setLimitKey : null}
						/>
					</div>
				)}
			</div>
		</div>
	);
}

/**
 * One fact about the server in its header.
 *
 * @param props The fact's name and value.
 * @returns The fact.
 */
function Fact({
	label,
	children
}: {
	readonly label: string;
	readonly children: ReactNode;
}): ReactNode {
	return (
		<div className="rounded-[10px] bg-background/60 px-3.5 py-2">
			<dt className="text-[13.5px] text-subtle">{label}</dt>
			<dd className="text-[15.5px] font-semibold break-all">{children}</dd>
		</div>
	);
}

/**
 * A quiet line for a list with nothing in it.
 *
 * @param props What to say.
 * @returns The line.
 */
function Empty({ children }: { readonly children: ReactNode }): ReactNode {
	return (
		<p className="rounded-[10px] bg-background/60 px-4 py-6 text-center text-[15px] text-muted-foreground">
			{children}
		</p>
	);
}

/**
 * Every limit the server has, what its plan gives, and what it has now. Picking one sets it in the
 * raise form.
 *
 * @param props The server's tier and overrides, the limit picked, and what picking does.
 * @returns The table.
 */
function LimitTable({
	tierId,
	overrides,
	selected,
	onSelect
}: {
	readonly tierId: (typeof TIERS)[number]["id"];
	readonly overrides: readonly Override[];
	readonly selected: TierLimitKey;
	/** Picks a limit, or null when changes are locked. */
	readonly onSelect: ((key: TierLimitKey) => void) | null;
}): ReactNode {
	const keys = Object.keys(TIER_LIMITS) as TierLimitKey[];
	const groups = Object.entries(LIMIT_GROUPS)
		.map(([kind, title]) => ({
			title,
			keys: keys.filter(key => TIER_LIMITS[key].kind === kind)
		}))
		.filter(group => group.keys.length);

	return (
		<Card className="min-w-0">
			<h2 className="text-lg font-semibold">Every limit</h2>
			<p className="mb-4 text-[15px] text-muted-foreground">
				What the plan gives and what this server has now.
				{onSelect ? " Pick one to raise it." : ""}
			</p>
			<div className="grid gap-5">
				{groups.map(group => (
					<section key={group.title} className="grid gap-1">
						<h3 className="mb-1 text-[15px] font-semibold text-subtle">
							{group.title}
						</h3>
						{group.keys.map(key => {
							const plan = tierLimit(key, tierId);
							const now = overrides
								.filter(
									override => override.isActive && override.key === key
								)
								.reduce(
									(highest, override) =>
										Math.max(highest, override.value),
									plan
								);
							const isRaised = now > plan;
							const content = (
								<>
									<span className="min-w-0 flex-1 truncate">
										{TIER_LIMITS[key].label}
									</span>
									<span className="hidden w-28 text-right text-[14.5px] text-subtle tabular-nums sm:block">
										{isRaised ? formatLimit(key, plan) : ""}
									</span>
									<span
										className={cn(
											"w-36 text-right font-semibold tabular-nums",
											isRaised && "text-lilac"
										)}
									>
										{formatLimit(key, now)}
									</span>
								</>
							);
							const look =
								"flex min-h-11 w-full items-center gap-3 rounded-[8px] px-3 text-left text-[15.5px] transition-colors duration-150";

							return onSelect ? (
								<button
									key={key}
									type="button"
									aria-pressed={selected === key}
									onClick={() => onSelect(key)}
									className={cn(
										look,
										selected === key
											? "bg-secondary"
											: "hover:bg-background/60"
									)}
								>
									{content}
								</button>
							) : (
								<div key={key} className={look}>
									{content}
								</div>
							);
						})}
					</section>
				))}
			</div>
		</Card>
	);
}

/**
 * Whether a limit counts bytes, so it's entered in gigabytes.
 *
 * @param key The limit.
 * @returns Whether it counts bytes.
 */
function isBytes(key: TierLimitKey): boolean {
	return TIER_LIMITS[key].unit === "bytes";
}

/**
 * Formats a limit's value with its unit.
 *
 * @param key The limit.
 * @param value The value.
 * @returns The value, such as "40 rules" or "2 GB".
 */
function formatLimit(key: TierLimitKey, value: number): string {
	if (!Number.isFinite(value)) return "No limit";
	if (isBytes(key)) return formatBytes(value);

	return `${value.toLocaleString()} ${TIER_LIMITS[key].unit}`;
}

/**
 * The form that raises one of a server's limits above its plan.
 *
 * @param props The server, its tier, its overrides, the limit picked, and the session's token.
 * @returns The form.
 */
function RaiseLimit({
	guildId,
	tierId,
	overrides,
	limitKey: key,
	onLimitKeyChange: setKey,
	csrfToken
}: {
	readonly guildId: string;
	readonly tierId: (typeof TIERS)[number]["id"];
	readonly overrides: readonly Override[];
	/** The limit being raised, shared with the table beside the form. */
	readonly limitKey: TierLimitKey;
	readonly onLimitKeyChange: (key: TierLimitKey) => void;
	readonly csrfToken: string;
}): ReactNode {
	const router = useRouter();
	const keys = Object.keys(TIER_LIMITS) as TierLimitKey[];
	// The value typed, kept with the limit it was typed for, so picking another limit clears it.
	const [typed, setTyped] = useState({ key, value: "" });
	const value = typed.key === key ? typed.value : "";
	const setValue = (next: string): void => setTyped({ key, value: next });
	const [days, setDays] = useState("");
	const [note, setNote] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [isSaving, setSaving] = useState(false);
	const planValue = tierLimit(key, tierId);
	const current = overrides
		.filter(override => override.isActive && override.key === key)
		.reduce((highest, override) => Math.max(highest, override.value), planValue);
	const amount = Number(value) * (isBytes(key) ? 1_024 ** 3 : 1);
	const ceiling = hasLimitCeiling(key) ? limitCeiling(key) : Infinity;
	const isValid =
		value !== "" && amount > current && amount <= ceiling && Number.isFinite(amount);

	async function save(event: FormEvent): Promise<void> {
		event.preventDefault();
		setSaving(true);
		setError(null);

		try {
			await setLimitOverride({
				data: {
					guildId,
					key,
					value: Math.round(amount),
					days: days ? Number(days) : null,
					note,
					csrfToken
				}
			});
			setValue("");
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
				<h2 className="text-lg font-semibold">Raise a limit</h2>
				<p className="text-[15px] text-muted-foreground">
					Gives this server more of one limit than its plan does. It replaces the
					last raise you set for that limit.
				</p>
				<div className="grid gap-1.5">
					<label htmlFor="limit" className="grid gap-0.5 text-[15px] font-semibold">
						Limit
						<Hint>
							Which of the plan's limits to raise. Only this server gets more.
						</Hint>
					</label>
					<Select
						value={key}
						onValueChange={next => {
							if (isTierLimitKey(next)) setKey(next);
						}}
					>
						<SelectTrigger
							id="limit"
							className="w-full rounded-[10px] bg-background text-base data-[size=default]:h-11"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent className="max-h-80">
							{keys.map(entry => (
								<SelectItem
									key={entry}
									value={entry}
									className="py-2 text-base"
								>
									{TIER_LIMITS[entry].label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
				<p className="text-[15px] text-muted-foreground">
					The plan gives {formatLimit(key, planValue)}
					{current > planValue
						? `, and it's raised to ${formatLimit(key, current)}`
						: ""}
					.
				</p>
				<label className="grid gap-1.5 text-[15px] font-semibold">
					New value
					{isBytes(key)
						? " in GB"
						: TIER_LIMITS[key].unit
							? `, in ${TIER_LIMITS[key].unit}`
							: ""}
					<Hint>
						It has to be more than the server has now
						{Number.isFinite(ceiling)
							? `, and at most ${formatLimit(key, ceiling)}`
							: ""}
						.{isBytes(key) ? " One GB is 1,024 MB." : ""}
					</Hint>
					<Input
						inputMode="decimal"
						placeholder={`More than ${isBytes(key) ? current / 1_024 ** 3 : current}`}
						value={value}
						onChange={event =>
							setValue(
								event.target.value.replace(
									isBytes(key) ? /[^\d.]/g : /\D/g,
									""
								)
							)
						}
						className="h-11 text-base font-normal"
					/>
				</label>
				<label className="grid gap-1.5 text-[15px] font-semibold">
					Days it lasts
					<Hint>
						How long the raise lasts. Leave it empty to keep it until someone
						revokes it.
					</Hint>
					<Input
						inputMode="numeric"
						placeholder="Leave empty for permanent"
						value={days}
						onChange={event =>
							setDays(event.target.value.replace(/\D/g, "").slice(0, 4))
						}
						className="h-11 text-base font-normal"
					/>
				</label>
				<label className="grid gap-1.5 text-[15px] font-semibold">
					Note
					<Hint>
						Why you did it. Only developers see it, here and in the audit log.
					</Hint>
					<Input
						placeholder="Why, for the record"
						maxLength={500}
						value={note}
						onChange={event => setNote(event.target.value)}
						className="h-11 text-base font-normal"
					/>
				</label>
				{error ? <Notice>{error}</Notice> : null}
				<Button type="submit" size="lg" disabled={isSaving || !isValid}>
					{isSaving ? "Saving…" : "Raise the limit"}
				</Button>
			</form>
		</Card>
	);
}

/**
 * One limit override in the server's history.
 *
 * @param props The override, the server's tier, and whether it can be revoked.
 * @returns The row.
 */
function OverrideRow({
	guildId,
	tierId,
	override,
	canRevoke,
	csrfToken
}: {
	readonly guildId: string;
	readonly tierId: (typeof TIERS)[number]["id"];
	readonly override: Override;
	readonly canRevoke: boolean;
	readonly csrfToken: string;
}): ReactNode {
	const router = useRouter();
	const status = override.isActive ? "Active" : override.revokedAt ? "Revoked" : "Expired";
	const key = isTierLimitKey(override.key) ? override.key : null;
	const label = key ? TIER_LIMITS[key].label : override.key;

	return (
		<li className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[10px] bg-background/60 px-4 py-3">
			<div className="min-w-0 flex-1">
				<p className="font-semibold">
					{label}: {key ? formatLimit(key, override.value) : override.value}{" "}
					<span
						className={cn(
							"ml-1 rounded-full px-2 py-0.5 text-[13px]",
							override.isActive
								? "bg-success/15 text-success"
								: "bg-secondary text-subtle"
						)}
					>
						{status}
					</span>
				</p>
				<p className="text-[14px] text-muted-foreground">
					{key ? `The plan gives ${formatLimit(key, tierLimit(key, tierId))}. ` : ""}
					Set on{" "}
					{new Date(override.createdAt).toLocaleDateString(undefined, {
						dateStyle: "medium"
					})}
					{override.expiresAt
						? `, until ${new Date(override.expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" })}`
						: ", permanent"}
				</p>
				{override.note ? (
					<p className="text-[14px] break-words text-subtle">{override.note}</p>
				) : null}
			</div>
			{override.isActive && canRevoke ? (
				<Confirm
					variant="secondary"
					size="sm"
					title={`Revoke the ${label} raise?`}
					description="The server goes back to what its plan and any other raises give it."
					action="Revoke"
					isDestructive
					onConfirm={async () => {
						await revokeLimitOverride({
							data: { guildId, overrideId: override.id, csrfToken }
						});
						await router.invalidate();
					}}
				>
					Revoke
				</Confirm>
			) : null}
		</li>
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
				<fieldset className="grid gap-1.5">
					<legend className="mb-1.5 text-[15px] font-semibold">Plan</legend>
					<Hint>The plan this server is on. {TIERS[0].name} is the free one.</Hint>
					<div className="mt-1 grid grid-cols-2 gap-2">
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
					</div>
				</fieldset>
				<label className="grid gap-1.5 text-[15px] font-semibold">
					Days it lasts
					<Hint>
						{tier === TIERS[0].id
							? `${TIERS[0].name} is free and never ends.`
							: `How long the plan lasts before the server drops back to ${TIERS[0].name}. Leave it empty for no end.`}
					</Hint>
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
					<Hint>
						Why you did it. Only developers see it, here and in the audit log.
					</Hint>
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
				<Confirm
					variant="secondary"
					size="sm"
					title={`Revoke this ${grant.tier} grant?`}
					description="The server loses this plan right away, unless another grant gives it."
					action="Revoke"
					isDestructive
					onConfirm={async () => {
						await revokeGrant({
							data: { guildId, grantId: grant.id, csrfToken }
						});
						await router.invalidate();
					}}
				>
					Revoke
				</Confirm>
			) : null}
		</li>
	);
}
