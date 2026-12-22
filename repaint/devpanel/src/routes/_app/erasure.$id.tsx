import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Card, Confirm, Hint, Notice, PageHeading, UnlockChanges } from "@/components/Panel";
import { Checkbox } from "@/components/ui/Checkbox";
import { getErasure, resolveErasure, type ErasureDetails } from "@/server/Tools";

export const Route = createFileRoute("/_app/erasure/$id")({
	loader: ({ params }) => getErasure({ data: { id: Number(params.id) } }),
	component: Erasure
});

/**
 * One erasure request: who asked, what Repaint holds about them, and the decision.
 *
 * @returns The page.
 */
function Erasure(): ReactNode {
	const request = Route.useLoaderData();
	const { signed } = Route.useRouteContext();
	const isPending = request.status === "Pending";

	return (
		<>
			<Link
				to="/erasure"
				className="mb-4 inline-flex items-center gap-1.5 text-[15px] font-semibold text-muted-foreground hover:text-foreground"
			>
				<ArrowLeft className="size-4" />
				All requests
			</Link>
			<PageHeading title={request.username}>
				{request.userId}. Sent{" "}
				{new Date(request.createdAt).toLocaleString(undefined, {
					dateStyle: "medium",
					timeStyle: "short"
				})}
				{isPending
					? `, due by ${new Date(request.dueAt).toLocaleDateString(undefined, { dateStyle: "medium" })}.`
					: "."}
			</PageHeading>
			<div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,400px)]">
				<div className="grid min-w-0 gap-4">
					<Card>
						<h2 className="mb-1 text-lg font-semibold">What Repaint holds</h2>
						<p className="mb-3 text-[15px] text-muted-foreground">
							Cached messages expire within 14 days on their own, inside the
							deadline, so they aren't listed. Transcripts are encrypted with
							keys Repaint doesn't have.
						</p>
						<HeldData request={request} canErase={isPending && signed.canWrite} />
					</Card>
				</div>
				{/* The request itself stays in view beside what's held. */}
				<div className="grid gap-4 lg:sticky lg:top-24">
					{isPending && !signed.canWrite ? (
						<UnlockChanges csrfToken={signed.csrfToken} />
					) : null}
					{request.note ? (
						<Card>
							<h2 className="mb-2 text-lg font-semibold">What they wrote</h2>
							<p className="whitespace-pre-wrap break-words text-[15.5px]">
								{request.note}
							</p>
						</Card>
					) : null}
					{isPending ? null : (
						<Card>
							<h2 className="mb-2 text-lg font-semibold">{request.status}</h2>
							<p className="whitespace-pre-wrap break-words text-[15.5px]">
								{request.resolution}
							</p>
						</Card>
					)}
					{request.note || !isPending ? null : (
						<Card>
							<p className="text-[15px] text-muted-foreground">
								They didn't write anything with the request.
							</p>
						</Card>
					)}
				</div>
			</div>
		</>
	);
}

/**
 * The data held about the person, place by place, with the erase and decline decisions.
 *
 * @param props The request, and whether it can be resolved now.
 * @returns The list and its actions.
 */
function HeldData({
	request,
	canErase
}: {
	readonly request: ErasureDetails;
	readonly canErase: boolean;
}): ReactNode {
	const { signed } = Route.useRouteContext();
	const router = useRouter();
	// What's about them is chosen to start with; what they did as a moderator isn't.
	const [chosen, setChosen] = useState<ReadonlySet<string>>(
		() =>
			new Set(
				request.data
					.filter(entry => entry.role === "subject" && entry.rows)
					.map(entry => entry.key)
			)
	);
	const [reason, setReason] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [isSaving, setSaving] = useState(false);
	const held = request.data.filter(entry => entry.rows > 0);

	async function resolve(decision: "erase" | "decline"): Promise<void> {
		setSaving(true);
		setError(null);

		try {
			await resolveErasure({
				data:
					decision === "erase"
						? {
								decision,
								id: request.id,
								keys: [...chosen],
								csrfToken: signed.csrfToken
							}
						: { decision, id: request.id, reason, csrfToken: signed.csrfToken }
			});
			await router.invalidate();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : "That didn't save.");
		} finally {
			setSaving(false);
		}
	}

	if (!held.length) return <p className="text-muted-foreground">Nothing is held about them.</p>;

	return (
		<div className="grid gap-4">
			<Hint>
				Tick each kind of data to erase. The number is how many records are held. What
				they did as a moderator is kept unless you tick it.
			</Hint>
			{(["subject", "actor"] as const).map(role => {
				const entries = held.filter(entry => entry.role === role);
				if (!entries.length) return null;

				return (
					<fieldset key={role} className="grid gap-1.5">
						<legend className="mb-1 text-[15px] font-semibold text-subtle">
							{role === "subject"
								? "About them"
								: "What they did as a moderator"}
						</legend>
						{entries.map(entry => (
							<label
								key={entry.key}
								className="flex min-h-11 cursor-pointer items-center gap-3 rounded-[10px] bg-background/60 px-3 py-2 transition-colors duration-150 hover:bg-background/90"
							>
								<Checkbox
									disabled={!canErase}
									checked={chosen.has(entry.key)}
									onCheckedChange={isChecked => {
										const next = new Set(chosen);
										if (isChecked === true) next.add(entry.key);
										else next.delete(entry.key);
										setChosen(next);
									}}
								/>
								<span className="min-w-0 flex-1">{entry.label}</span>
								<span className="font-semibold tabular-nums">
									{entry.rows.toLocaleString()}
								</span>
							</label>
						))}
					</fieldset>
				);
			})}
			{canErase ? (
				<>
					{error ? <Notice>{error}</Notice> : null}
					<Confirm
						variant="destructive"
						size="lg"
						disabled={isSaving || !chosen.size}
						title={`Erase ${request.username}'s data?`}
						description={`This erases ${chosen.size} kinds of data, and it can't be undone.`}
						action="Erase"
						isDestructive
						onConfirm={() => resolve("erase")}
					>
						Erase what's chosen
					</Confirm>
					<div className="grid gap-2 border-t border-border pt-4">
						<label htmlFor="reason" className="text-[15px] font-semibold">
							Or decline, with the reason they'll be given
						</label>
						<textarea
							id="reason"
							value={reason}
							maxLength={2_000}
							onChange={event => setReason(event.target.value)}
							className="min-h-24 rounded-[10px] border border-input bg-background p-3 text-[15px] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
						/>
						<Confirm
							variant="secondary"
							disabled={isSaving || !reason.trim()}
							title={`Decline ${request.username}'s request?`}
							description="They'll be told, with the reason you gave."
							action="Decline"
							onConfirm={() => resolve("decline")}
						>
							Decline
						</Confirm>
					</div>
				</>
			) : null}
		</div>
	);
}
