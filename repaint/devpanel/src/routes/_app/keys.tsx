import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { Check, Copy, Search } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { TIERS } from "@repaint/config/tiers";

import { Card, Confirm, Hint, Notice, PageHeading, UnlockChanges } from "@/components/Panel";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { cn } from "@/lib/Utils";
import { createKey, listKeys, revokeKey, type Key } from "@/server/Tools";

export const Route = createFileRoute("/_app/keys")({
	validateSearch: (search: Record<string, unknown>): { code?: string } => ({
		code:
			typeof search.code === "string" && search.code ? search.code.slice(0, 64) : undefined
	}),
	loaderDeps: ({ search }) => ({ code: search.code }),
	loader: ({ deps }) => listKeys({ data: { code: deps.code } }),
	component: Keys
});

/** The plans a key can grant: every plan but the free one. */
const PAID_TIERS = TIERS.slice(1);

/**
 * Creates keys that grant a plan, finds them, and revokes them.
 *
 * @returns The page.
 */
function Keys(): ReactNode {
	const { code } = Route.useSearch();
	const { keys, isSearch } = Route.useLoaderData();
	const { signed } = Route.useRouteContext();
	const navigate = useNavigate();
	const [search, setSearch] = useState(code ?? "");

	function find(event: FormEvent): void {
		event.preventDefault();
		void navigate({ to: "/keys", search: search.trim() ? { code: search.trim() } : {} });
	}

	return (
		<>
			<PageHeading title="Keys">
				Make keys that give a server a plan when someone redeems them on the dashboard.
			</PageHeading>
			<div className="grid items-start gap-5 lg:grid-cols-[minmax(0,400px)_minmax(0,1fr)]">
				{/* The form stays in view while the list beside it scrolls. */}
				<div className="grid gap-4 lg:sticky lg:top-24">
					{signed.canWrite ? (
						<CreateKey csrfToken={signed.csrfToken} />
					) : (
						<UnlockChanges csrfToken={signed.csrfToken} />
					)}
				</div>
				<Card className="min-w-0">
					<p className="mb-2 text-[15px] text-muted-foreground">
						Shows the newest 100 keys. Paste a whole key to find that one; only
						its hash is stored, so part of a key won't match.
					</p>
					<form onSubmit={find} className="mb-4 flex gap-2">
						<label htmlFor="key" className="sr-only">
							Key
						</label>
						<Input
							id="key"
							placeholder="Find a key, such as REPAINT-ABCDE-…"
							value={search}
							onChange={event => setSearch(event.target.value)}
							className="h-11 text-base"
						/>
						<Button type="submit" size="lg">
							<Search />
							Find
						</Button>
					</form>
					{keys.length ? (
						<ul className="grid gap-2">
							{keys.map(key => (
								<KeyRow
									key={key.id}
									entry={key}
									canRevoke={signed.canWrite}
									csrfToken={signed.csrfToken}
								/>
							))}
						</ul>
					) : (
						<p className="text-muted-foreground">
							{isSearch
								? "No key matches that."
								: "No keys have been made yet."}
						</p>
					)}
				</Card>
			</div>
		</>
	);
}

/**
 * The form that makes a key, and the key it made, shown once.
 *
 * @param props The session's token.
 * @returns The form.
 */
function CreateKey({ csrfToken }: { readonly csrfToken: string }): ReactNode {
	const router = useRouter();
	const [tier, setTier] = useState<number>(PAID_TIERS[0]?.id ?? TIERS[0].id);
	const [days, setDays] = useState("30");
	const [uses, setUses] = useState("1");
	const [note, setNote] = useState("");
	const [made, setMade] = useState<string | null>(null);
	const [isCopied, setCopied] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [isSaving, setSaving] = useState(false);

	async function save(event: FormEvent): Promise<void> {
		event.preventDefault();
		setSaving(true);
		setError(null);

		try {
			const { code } = await createKey({
				data: {
					tier,
					days: days ? Number(days) : null,
					uses: Number(uses) || 1,
					note,
					csrfToken
				}
			});
			setMade(code);
			setCopied(false);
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
				<h2 className="text-lg font-semibold">Make a key</h2>
				<fieldset className="grid gap-1.5">
					<legend className="mb-1.5 text-[15px] font-semibold">Plan</legend>
					<Hint>
						The plan a server gets when someone redeems the key on the dashboard.
					</Hint>
					<div className="mt-1 grid grid-cols-2 gap-2">
						{PAID_TIERS.map(entry => (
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
					Days the plan lasts
					<Hint>Counted from when it's redeemed. Leave it empty for no end.</Hint>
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
					Times it can be redeemed
					<Hint>
						Each time gives one server the plan. Use 1 for a key meant for one
						person.
					</Hint>
					<Input
						inputMode="numeric"
						value={uses}
						onChange={event =>
							setUses(event.target.value.replace(/\D/g, "").slice(0, 4))
						}
						className="h-11 text-base font-normal"
					/>
				</label>
				<label className="grid gap-1.5 text-[15px] font-semibold">
					Note
					<Hint>
						Who it's for, so you can tell keys apart later. Only developers see
						it.
					</Hint>
					<Input
						placeholder="Who it's for"
						maxLength={500}
						value={note}
						onChange={event => setNote(event.target.value)}
						className="h-11 text-base font-normal"
					/>
				</label>
				{error ? <Notice>{error}</Notice> : null}
				<Button type="submit" size="lg" disabled={isSaving || Number(uses) < 1}>
					{isSaving ? "Making…" : "Make the key"}
				</Button>
				{made ? (
					<div
						key={made}
						className="grid animate-in gap-2 rounded-[10px] bg-background/60 p-3 duration-300 ease-out-quint fade-in slide-in-from-top-2"
					>
						<p className="text-[15px] text-muted-foreground">
							Copy it now. Only its hash is kept, so it can't be shown again.
						</p>
						<div className="flex items-center gap-2">
							<code className="min-w-0 flex-1 font-mono text-[15px] break-all">
								{made}
							</code>
							<Button
								type="button"
								variant="secondary"
								size="sm"
								onClick={async () => {
									await navigator.clipboard.writeText(made);
									setCopied(true);
								}}
							>
								{isCopied ? (
									<Check className="animate-in duration-200 zoom-in-50 fade-in" />
								) : (
									<Copy />
								)}
								{isCopied ? "Copied" : "Copy"}
							</Button>
						</div>
					</div>
				) : null}
			</form>
		</Card>
	);
}

/**
 * One key in the list.
 *
 * @param props The key, and whether it can be revoked.
 * @returns The row.
 */
function KeyRow({
	entry,
	canRevoke,
	csrfToken
}: {
	readonly entry: Key;
	readonly canRevoke: boolean;
	readonly csrfToken: string;
}): ReactNode {
	const router = useRouter();
	const status = entry.isRedeemable ? "Redeemable" : entry.revokedAt ? "Revoked" : "Used up";

	return (
		<li className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[10px] bg-background/60 px-4 py-3">
			<div className="min-w-0 flex-1">
				<p className="font-semibold">
					{entry.tier}
					{entry.days ? ` for ${entry.days} days` : ", permanent"}{" "}
					<span
						className={cn(
							"ml-1 rounded-full px-2 py-0.5 text-[13px]",
							entry.isRedeemable
								? "bg-success/15 text-success"
								: "bg-secondary text-subtle"
						)}
					>
						{status}
					</span>
				</p>
				<p className="text-[14px] text-muted-foreground">
					Redeemed {entry.uses} of {entry.maxUses}{" "}
					{entry.maxUses === 1 ? "time" : "times"}, made on{" "}
					{new Date(entry.createdAt).toLocaleDateString(undefined, {
						dateStyle: "medium"
					})}
				</p>
				{entry.note ? (
					<p className="text-[14px] break-words text-subtle">{entry.note}</p>
				) : null}
			</div>
			{entry.isRedeemable && canRevoke ? (
				<Confirm
					variant="secondary"
					size="sm"
					title="Revoke this key?"
					description="Nobody can redeem it any more. Plans already given from it stay."
					action="Revoke"
					isDestructive
					onConfirm={async () => {
						await revokeKey({ data: { keyId: entry.id, csrfToken } });
						await router.invalidate();
					}}
				>
					Revoke
				</Confirm>
			) : null}
		</li>
	);
}
