import { useServerFn } from "@tanstack/react-start";
import { useEffect, useState } from "react";
import type { DashboardReviewPlan, DashboardReviewReply } from "@repaint/dashboard-contracts";
import { Button } from "@/components/ui/Button";
import { useShortcuts } from "@/lib/ModerationDashboard";
import {
	deleteCaseMessages,
	loadReviewPlan,
	moveCase,
	punishCaseMember,
	reviewCase
} from "@/server/ModerationDashboard";
import { Select, Fold } from "./Controls";
import { ActionDialog, ActionList, CloseOffer, PunishDialog } from "./ReviewDialogs";

/**
 * Which of the panel's dialogs is open.
 */
type OpenDialog = "confirm" | "dismiss" | "delete" | "punish" | "move" | null;

/** Properties for a case's review controls. */
interface ReviewPanelProps {
	/** The server. */
	readonly guildId: string;

	/** The case. */
	readonly caseId: number;

	/** The session's token for changes. */
	readonly csrfToken: string;

	/** Hears that the case changed, so the case and its list are read again. */
	readonly onChanged: () => void;
}

/**
 * Lets a reviewer confirm a case, mark it a false positive, delete its messages, or punish its
 * member, through the same checks as its alert. Each asks first, saying what would run, drop, or be
 * undone. C and D open the confirm and false positive dialogs; no key alone changes anything.
 */
export function ReviewPanel({ guildId, caseId, csrfToken, onChanged }: ReviewPanelProps) {
	const readPlan = useServerFn(loadReviewPlan);
	const review = useServerFn(reviewCase);
	const remove = useServerFn(deleteCaseMessages);
	const punish = useServerFn(punishCaseMember);
	const move = useServerFn(moveCase);
	const [moveTo, setMoveTo] = useState("");
	const [plan, setPlan] = useState<DashboardReviewPlan | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [reply, setReply] = useState<DashboardReviewReply | null>(null);
	const [dialog, setDialog] = useState<OpenDialog>(null);
	const [reads, setReads] = useState(0);
	// After a punishment, whether to offer confirming the case too.
	const [isOffering, setOffering] = useState(false);
	const ready = plan?.status === "ready" ? plan : null;
	const change = { guildId, caseId, csrfToken };

	useEffect(() => {
		let isCurrent = true;
		readPlan({ data: { guildId, caseId } })
			.then(result => {
				if (isCurrent) setPlan(result);
			})
			.catch((failure: unknown) => {
				if (isCurrent)
					setError(
						failure instanceof Error
							? failure.message
							: "Could not load the review."
					);
			});
		return () => {
			isCurrent = false;
		};
	}, [guildId, caseId, reads]);

	useShortcuts(
		ready
			? {
					c: () => {
						if (ready.confirm.kind !== "discord_only") setDialog("confirm");
					},
					d: () => setDialog("dismiss")
				}
			: {},
		1
	);

	/**
	 * Shows how an action went, and reads the case and the plan again.
	 */
	const finish = (result: DashboardReviewReply) => {
		setDialog(null);
		setOffering(false);
		setReply(result);
		setReads(count => count + 1);
		onChanged();
	};

	if (error)
		return (
			<p role="alert" className="text-[15px] text-destructive">
				{error}
			</p>
		);
	// Holds the buttons' row, so what's below doesn't jump down once they arrive.
	if (!plan) return <div aria-hidden="true" className="h-10" />;
	if (plan.status === "not_reviewer")
		return (
			<p className="text-[15px] text-muted-foreground">
				Only server admins and AI Auto Moderation&apos;s reviewer roles can review
				cases.
			</p>
		);

	const outcome = reply ? (
		<p
			role="status"
			className={
				reply.done
					? "text-[15px] text-muted-foreground"
					: "text-[15px] text-destructive"
			}
		>
			{reply.message}
		</p>
	) : null;

	if (!ready) return <Fold>{outcome}</Fold>;

	const { confirm, dismiss } = ready;
	const isDiscordOnly = confirm.kind === "discord_only";
	const isPunishable = ready.punishments.some(choice => choice.blocked === null);
	const noun = ready.messages === 1 ? "message" : "messages";

	return (
		<div className="grid gap-3 duration-200 animate-in fade-in">
			<div className="flex flex-wrap gap-2">
				<Button
					className="rounded-[6px]"
					disabled={isDiscordOnly}
					onClick={() => setDialog("confirm")}
				>
					Confirm
				</Button>
				<Button
					variant="secondary"
					className="rounded-[6px]"
					onClick={() => setDialog("dismiss")}
				>
					False positive
				</Button>
				{ready.messages ? (
					<Button
						variant="secondary"
						className="rounded-[6px]"
						onClick={() => setDialog("delete")}
					>
						Delete messages
					</Button>
				) : null}
				{ready.punishments.length ? (
					<Button
						variant="secondary"
						className="rounded-[6px]"
						disabled={!isPunishable}
						onClick={() => setDialog("punish")}
					>
						Punish
					</Button>
				) : null}
				{ready.moveTargets.length ? (
					<Button
						variant="secondary"
						className="rounded-[6px]"
						onClick={() => {
							setMoveTo(ready.moveTargets[0]?.id ?? "");
							setDialog("move");
						}}
					>
						Move
					</Button>
				) : null}
			</div>
			{isDiscordOnly ? (
				<p className="text-[15px] text-muted-foreground">{confirm.note}</p>
			) : null}
			<Fold>{outcome}</Fold>
			<Fold>
				{isOffering && !isDiscordOnly ? (
					<CloseOffer
						question="Confirm the case too, or keep it open?"
						closeLabel="Confirm case"
						onClose={() => setDialog("confirm")}
						onKeep={() => setOffering(false)}
					/>
				) : null}
			</Fold>
			{dialog === "confirm" ? (
				<ActionDialog
					title="Confirm this case?"
					description={confirm.note ?? undefined}
					confirmLabel="Confirm case"
					busyLabel="Saving…"
					onRun={() =>
						review({
							data: {
								...change,
								verdict: "confirm",
								expected:
									confirm.kind === "full" ? "full" : "deletions_only"
							}
						})
					}
					onDone={finish}
					onClose={() => setDialog(null)}
				>
					<ActionList
						title="What happens"
						items={confirm.runs}
						empty="Nothing else happens. The case just closes as confirmed."
					/>
					{confirm.dropped.length ? (
						<ActionList title="Won't happen" items={confirm.dropped} />
					) : null}
				</ActionDialog>
			) : null}
			{dialog === "dismiss" ? (
				<ActionDialog
					title="Mark as a false positive?"
					confirmLabel="Mark false positive"
					busyLabel="Saving…"
					onRun={() => review({ data: { ...change, verdict: "dismiss" } })}
					onDone={finish}
					onClose={() => setDialog(null)}
				>
					<ActionList
						title="Undone where possible"
						items={dismiss.undoes}
						empty="Nothing to undo. The case just closes as a false positive."
					/>
					{dismiss.cancels.length ? (
						<ActionList title="Cancelled" items={dismiss.cancels} />
					) : null}
				</ActionDialog>
			) : null}
			{dialog === "delete" ? (
				<ActionDialog
					title={`Delete ${ready.messages} flagged ${noun}?`}
					description="Repaint deletes them where you and Repaint can manage messages. The case stays open for review."
					confirmLabel={`Delete ${noun}`}
					busyLabel="Deleting…"
					onRun={() => remove({ data: change })}
					onDone={finish}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog === "move" ? (
				<ActionDialog
					title="Move this case to another flow?"
					description="That flow takes the case under its own rules, and it then waits for review there. Nothing is done to the member."
					confirmLabel="Move case"
					busyLabel="Moving…"
					onRun={() => move({ data: { ...change, flowId: moveTo } })}
					onDone={finish}
					onClose={() => setDialog(null)}
				>
					<Select
						label="Flow"
						value={moveTo}
						className="w-full"
						options={ready.moveTargets.map(target => ({
							value: target.id,
							label: target.name
						}))}
						onChange={setMoveTo}
					/>
				</ActionDialog>
			) : null}
			{dialog === "punish" ? (
				<PunishDialog
					choices={ready.punishments}
					description="The punishment's own checks apply, as they would for its command. You can confirm the case afterwards."
					onPunish={data => punish({ data: { ...change, ...data } })}
					onDone={result => {
						finish(result);
						setOffering(result.done);
					}}
					onClose={() => setDialog(null)}
				/>
			) : null}
		</div>
	);
}
