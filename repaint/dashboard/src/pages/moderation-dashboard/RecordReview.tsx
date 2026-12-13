import { getRouteApi } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState, type ReactElement } from "react";
import type {
	DashboardBanRequestDetail,
	DashboardReportContent,
	DashboardReportDetail,
	DashboardReviewReply
} from "@repaint/dashboard-contracts";
import { Button } from "@/components/ui/Button";
import { formatPerson, useShortcuts } from "@/lib/ModerationDashboard";
import {
	deleteReportedMessage,
	loadReportContent,
	punishReportedMember,
	reviewBanRequest,
	reviewReport
} from "@/server/ModerationDashboard";
import { AgeConfirmationDialog, useAgeConfirmation } from "./AgeConfirmation";
import { Fold } from "./Controls";
import { ActionDialog, CloseOffer, PunishDialog } from "./ReviewDialogs";

/**
 * The moderation dashboard's route, which holds the session's token for changes.
 */
const MODERATION_ROUTE = getRouteApi("/_app/moderation/$guildId");

/**
 * Which of a report's dialogs is open.
 */
type ReportDialogKind = "resolve" | "disregard" | "original" | "reference" | "punish" | null;

/**
 * Which of a ban request's dialogs is open.
 */
type BanRequestDialogKind = "accept" | "deny" | "disregard" | null;

/**
 * Where showing a report's text stands.
 */
export type ReportTextState =
	| { readonly status: "hidden" | "loading" | "asking" }
	| {
			readonly status: "shown";
			readonly content: Extract<DashboardReportContent, { status: "shown" }>;
	  }
	| { readonly status: "failed"; readonly message: string };

/**
 * Shows how the last review went.
 */
function ReplyLine({
	reply
}: {
	/**
	 * How it went, if anything was done.
	 */
	readonly reply: DashboardReviewReply | null;
}) {
	if (!reply) return null;

	return (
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
	);
}

/**
 * Lets a report's reviewer resolve or disregard it, delete its messages, or punish its author,
 * through its review message's own code. Each asks first. C and D open resolve and disregard.
 */
export function ReportReview({
	guildId,
	detail,
	onChanged
}: {
	/**
	 * The server.
	 */
	readonly guildId: string;
	/**
	 * The report, as the viewer may act on it.
	 */
	readonly detail: DashboardReportDetail;
	/**
	 * Hears that the report changed.
	 */
	readonly onChanged: () => void;
}) {
	const { csrfToken } = MODERATION_ROUTE.useLoaderData();
	const review = useServerFn(reviewReport);
	const remove = useServerFn(deleteReportedMessage);
	const punish = useServerFn(punishReportedMember);
	const [dialog, setDialog] = useState<ReportDialogKind>(null);
	const [reply, setReply] = useState<DashboardReviewReply | null>(null);
	// After a punishment, whether to offer resolving the report too.
	const [isOffering, setOffering] = useState(false);
	const change = { guildId, csrfToken, reportId: detail.id };
	const original = detail.messages.find(message => message.which === "original");
	const reference = detail.messages.find(message => message.which === "reference");
	const isPunishable = detail.punishments.some(choice => choice.blocked === null);

	useShortcuts(
		detail.canReview
			? { c: () => setDialog("resolve"), d: () => setDialog("disregard") }
			: {},
		1
	);

	const finish = (result: DashboardReviewReply) => {
		setDialog(null);
		setOffering(false);
		setReply(result);
		onChanged();
	};

	if (!detail.canReview) return <ReplyLine reply={reply} />;

	return (
		<div className="grid gap-3 duration-200 animate-in fade-in">
			<div className="flex flex-wrap gap-2">
				<Button className="rounded-[6px]" onClick={() => setDialog("resolve")}>
					Resolve
				</Button>
				<Button
					variant="secondary"
					className="rounded-[6px]"
					onClick={() => setDialog("disregard")}
				>
					Disregard
				</Button>
				{original && !original.deletion ? (
					<Button
						variant="secondary"
						className="rounded-[6px]"
						onClick={() => setDialog("original")}
					>
						Delete message
					</Button>
				) : null}
				{reference && !reference.deletion ? (
					<Button
						variant="secondary"
						className="rounded-[6px]"
						onClick={() => setDialog("reference")}
					>
						Delete replied message
					</Button>
				) : null}
				{detail.punishments.length ? (
					<Button
						variant="secondary"
						className="rounded-[6px]"
						disabled={!isPunishable}
						onClick={() => setDialog("punish")}
					>
						Punish
					</Button>
				) : null}
			</div>
			<ReplyLine reply={reply} />
			<Fold>
				{isOffering ? (
					<CloseOffer
						question="Resolve the report too, or keep it open?"
						closeLabel="Resolve report"
						onClose={() => setDialog("resolve")}
						onKeep={() => setOffering(false)}
					/>
				) : null}
			</Fold>
			{dialog === "resolve" || dialog === "disregard" ? (
				<ActionDialog
					title={
						dialog === "resolve"
							? "Resolve this report?"
							: "Disregard this report?"
					}
					description={
						dialog === "resolve"
							? "Resolving closes the report as acted on, and runs what the server's report settings do on resolving."
							: "Disregarding closes the report without action."
					}
					confirmLabel={dialog === "resolve" ? "Resolve" : "Disregard"}
					busyLabel="Saving…"
					onRun={() => review({ data: { ...change, action: dialog } })}
					onDone={finish}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog === "original" || dialog === "reference" ? (
				<ActionDialog
					title={
						dialog === "original"
							? "Delete the reported message?"
							: "Delete the message it replied to?"
					}
					description="Repaint deletes it where you and Repaint can manage messages. The report stays waiting."
					confirmLabel="Delete message"
					busyLabel="Deleting…"
					onRun={() => remove({ data: { ...change, which: dialog } })}
					onDone={finish}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog === "punish" ? (
				<PunishDialog
					choices={detail.punishments}
					description="The punishment's own checks apply, as they would for its command. You can resolve the report afterwards."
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

/**
 * Lets a ban request's reviewer accept, deny, or disregard it, through its review message's own
 * code. Each asks first. C and D open accept and deny.
 */
export function BanRequestReview({
	guildId,
	detail,
	onChanged
}: {
	/**
	 * The server.
	 */
	readonly guildId: string;
	/**
	 * The request, as the viewer may act on it.
	 */
	readonly detail: DashboardBanRequestDetail;
	/**
	 * Hears that the request changed.
	 */
	readonly onChanged: () => void;
}) {
	const { csrfToken } = MODERATION_ROUTE.useLoaderData();
	const review = useServerFn(reviewBanRequest);
	const [dialog, setDialog] = useState<BanRequestDialogKind>(null);
	const [reply, setReply] = useState<DashboardReviewReply | null>(null);
	const member = formatPerson(detail.member);

	useShortcuts(
		detail.canReview ? { c: () => setDialog("accept"), d: () => setDialog("deny") } : {},
		1
	);

	const finish = (result: DashboardReviewReply) => {
		setDialog(null);
		setReply(result);
		onChanged();
	};

	if (!detail.canReview) return <ReplyLine reply={reply} />;

	const run = (action: "accept" | "deny" | "disregard") => (reason: string | null) =>
		review({ data: { guildId, csrfToken, requestId: detail.id, action, reason } });

	return (
		<div className="grid gap-3">
			<div className="flex flex-wrap gap-2">
				<Button className="rounded-[6px]" onClick={() => setDialog("accept")}>
					Accept
				</Button>
				<Button
					variant="secondary"
					className="rounded-[6px]"
					onClick={() => setDialog("deny")}
				>
					Deny
				</Button>
				<Button
					variant="secondary"
					className="rounded-[6px]"
					onClick={() => setDialog("disregard")}
				>
					Disregard
				</Button>
			</div>
			<ReplyLine reply={reply} />
			{dialog === "accept" ? (
				<ActionDialog
					title={`Ban ${member}?`}
					description="Accepting bans them as requested, through the ban request's own checks."
					confirmLabel="Accept and ban"
					busyLabel="Banning…"
					onRun={run("accept")}
					onDone={finish}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog === "deny" ? (
				<ActionDialog
					title="Deny this ban request?"
					description="Denying closes it without a ban, and lifts a timeout Repaint gave while it waited."
					confirmLabel="Deny"
					busyLabel="Saving…"
					reason={{ label: "Why it's denied", isRequired: false }}
					onRun={run("deny")}
					onDone={finish}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog === "disregard" ? (
				<ActionDialog
					title="Disregard this ban request?"
					description="Disregarding closes it without a ban, and lifts a timeout Repaint gave while it waited."
					confirmLabel="Disregard"
					busyLabel="Saving…"
					onRun={run("disregard")}
					onDone={finish}
					onClose={() => setDialog(null)}
				/>
			) : null}
		</div>
	);
}

/**
 * Shows a waiting report's text on request, once the viewer confirms their age, from the channels
 * they can read.
 *
 * @param guildId The server.
 * @param reportId The report.
 * @returns Where showing it stands, and how to ask for it.
 */
export function useReportText(
	guildId: string,
	reportId: number
): {
	readonly state: ReportTextState;
	readonly show: () => void;
	readonly dialog: ReactElement | null;
} {
	const { csrfToken } = MODERATION_ROUTE.useLoaderData();
	const age = useAgeConfirmation();
	const read = useServerFn(loadReportContent);
	const [state, setState] = useState<ReportTextState>({ status: "hidden" });

	const show = async () => {
		setState({ status: "loading" });
		try {
			const result = await read({ data: { guildId, reportId } });

			if (result.status === "unconfirmed") {
				age.setConfirmedAt(null);
				setState({ status: "asking" });
			} else if (result.status === "shown") setState({ status: "shown", content: result });
			else
				setState({
					status: "failed",
					message:
						result.status === "closed"
							? "A closed report's text is only on its message in Discord."
							: "This report no longer exists."
				});
		} catch (failure) {
			setState({
				status: "failed",
				message: failure instanceof Error ? failure.message : "Could not load the text."
			});
		}
	};

	const dialog =
		state.status === "asking" ? (
			<AgeConfirmationDialog
				guildId={guildId}
				csrfToken={csrfToken}
				onConfirmed={confirmedAt => {
					age.setConfirmedAt(confirmedAt);
					void show();
				}}
				onClose={() =>
					setState(current =>
						current.status === "asking" ? { status: "hidden" } : current
					)
				}
			/>
		) : null;

	return { state, show: () => void show(), dialog };
}
