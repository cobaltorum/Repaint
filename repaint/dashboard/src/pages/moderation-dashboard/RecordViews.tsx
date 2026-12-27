import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useState, type ReactNode } from "react";
import type {
	DashboardBanRequestDetail,
	DashboardBanRequestStatus,
	DashboardReportDetail,
	DashboardReportStatus,
	DashboardReportedMessage,
	DashboardReportedText
} from "@repaint/dashboard-contracts";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { formatChannel, formatPerson, formatTime } from "@/lib/ModerationDashboard";
import { useNames } from "@/lib/Names";
import { loadBanRequest, loadReport } from "@/server/ModerationDashboard";
import { BusyLabel, Modal, Fold } from "./Controls";
import { DialogLoading } from "./CaseView";
import { BanRequestReview, ReportReview, useReportText } from "./RecordReview";

/**
 * Why a viewer isn't shown a reported message's text, in words.
 */
const HIDDEN_TEXT: Record<NonNullable<DashboardReportedText["hidden"]>, string> = {
	withheld: "Its text is shown to nobody: AI Auto Moderation withheld it.",
	no_access: "Its text isn't shown: you can't read the channel it was posted in."
};

/**
 * What each report status is called, as its review message says it.
 */
const REPORT_STATUS_NAMES: Record<DashboardReportStatus, string> = {
	Pending: "Waiting for review",
	Resolved: "Resolved",
	Disregarded: "Disregarded",
	AutoResolved: "Resolved automatically",
	AutoDisregarded: "Disregarded automatically"
};

/**
 * What each ban request status is called, as its review message says it.
 */
const BAN_REQUEST_STATUS_NAMES: Record<DashboardBanRequestStatus, string> = {
	Pending: "Waiting for review",
	Accepted: "Accepted",
	Denied: "Denied",
	Disregarded: "Disregarded",
	Resolved: "Closed by a ban"
};

/**
 * How reading a record went.
 */
type LoadState<Detail> =
	| { readonly status: "loading" }
	| { readonly status: "ready"; readonly detail: Detail }
	| { readonly status: "missing" }
	| { readonly status: "failed"; readonly message: string };

/**
 * Reads a record when its dialog opens.
 *
 * @param guildId The server.
 * @param read Reads it.
 * @param key What it is, so another record reads again.
 * @param reads How often it was asked to read again, after a change.
 * @returns How reading it went.
 */
function useRecord<Detail>(
	guildId: string,
	read: () => Promise<Detail | null>,
	key: string,
	reads: number
): LoadState<Detail> {
	const [state, setState] = useState<LoadState<Detail>>({ status: "loading" });

	useEffect(() => {
		let isCurrent = true;
		if (!reads) setState({ status: "loading" });
		read()
			.then(detail => {
				if (isCurrent)
					setState(detail ? { status: "ready", detail } : { status: "missing" });
			})
			.catch((failure: unknown) => {
				if (isCurrent)
					setState({
						status: "failed",
						message:
							failure instanceof Error ? failure.message : "Could not load it."
					});
			});
		return () => {
			isCurrent = false;
		};
	}, [key, reads]);

	return useNames(guildId, state);
}

/** Properties for a record's dialog. */
interface RecordDialogProps {
	/** The server. */
	readonly guildId: string;

	/** The record. */
	readonly id: number;

	/** Hears that it changed, so the list behind it is read again. */
	readonly onChanged: () => void;

	/** Closes the dialog. */
	readonly onClose: () => void;
}

/**
 * Shows one member report: its messages, who reported it, and how it stands. What the messages
 * and the reporter say isn't shown here; the report's message in Discord has it.
 */
export function ReportDialog({ guildId, id, onChanged, onClose }: RecordDialogProps) {
	const read = useServerFn(loadReport);
	const [reads, setReads] = useState(0);
	const state = useRecord(
		guildId,
		() => read({ data: { guildId, reportId: id } }),
		`${guildId}:${id}`,
		reads
	);
	const changed = () => {
		setReads(count => count + 1);
		onChanged();
	};

	return (
		<Modal title="Member report" size="lg" onClose={onClose}>
			<RecordState state={state} missing="This report no longer exists.">
				{detail => (
					<ReportDetails guildId={guildId} detail={detail} onChanged={changed} />
				)}
			</RecordState>
		</Modal>
	);
}

/**
 * Shows one ban request: whom it's about, who asked and why, and how it stands.
 */
export function BanRequestDialog({ guildId, id, onChanged, onClose }: RecordDialogProps) {
	const read = useServerFn(loadBanRequest);
	const [reads, setReads] = useState(0);
	const state = useRecord(
		guildId,
		() => read({ data: { guildId, requestId: id } }),
		`${guildId}:${id}`,
		reads
	);
	const changed = () => {
		setReads(count => count + 1);
		onChanged();
	};

	return (
		<Modal title="Ban request" size="lg" onClose={onClose}>
			<RecordState state={state} missing="This ban request no longer exists.">
				{detail => (
					<BanRequestDetails guildId={guildId} detail={detail} onChanged={changed} />
				)}
			</RecordState>
		</Modal>
	);
}

/**
 * Shows a record once it's read, or why it isn't.
 */
function RecordState<Detail>({
	state,
	missing,
	children
}: {
	/**
	 * How reading it went.
	 */
	readonly state: LoadState<Detail>;
	/**
	 * What to say when there's no such record.
	 */
	readonly missing: string;
	/**
	 * Shows the record.
	 */
	readonly children: (detail: Detail) => ReactNode;
}) {
	if (state.status === "loading") return <DialogLoading />;
	if (state.status === "missing")
		return <p className="text-[15.5px] text-muted-foreground">{missing}</p>;
	if (state.status === "failed")
		return (
			<p role="alert" className="text-[15px] text-destructive">
				{state.message}
			</p>
		);

	return <>{children(state.detail)}</>;
}

/**
 * Lays out a member report.
 */
function ReportDetails({
	guildId,
	detail,
	onChanged
}: {
	/**
	 * The server.
	 */
	readonly guildId: string;
	/**
	 * The report.
	 */
	readonly detail: DashboardReportDetail;
	/**
	 * Hears that the report changed.
	 */
	readonly onChanged: () => void;
}) {
	const reporters = detail.reporters.map(formatPerson).join(", ");
	const text = useReportText(guildId, detail.id);
	const shown = text.state.status === "shown" ? text.state.content : null;
	const isWaiting = detail.status === "Pending";

	return (
		<div className="grid gap-6">
			<ReviewLink url={detail.reviewUrl} label="View report in Discord" />
			<ReportReview guildId={guildId} detail={detail} onChanged={onChanged} />
			{isWaiting ? (
				<p>
					{/* Stays in place once the text shows, so nothing below jumps. */}
					<Button
						variant="secondary"
						className="rounded-md"
						disabled={text.state.status === "loading"}
						aria-busy={text.state.status === "loading"}
						onClick={shown ? text.hide : text.show}
					>
						<BusyLabel isBusy={text.state.status === "loading"}>
							{shown ? "Hide reported text" : "Show reported text"}
						</BusyLabel>
					</Button>
				</p>
			) : null}
			<Fold>
				{text.state.status === "failed" ? (
					<p role="alert" className="text-[15px] text-destructive">
						{text.state.message}
					</p>
				) : null}
			</Fold>
			{text.dialog}
			<dl className="grid gap-2.5 rounded-lg bg-card px-5 py-4">
				<Fact term="Status">{REPORT_STATUS_NAMES[detail.status]}</Fact>
				<Fact term="Reported">{formatTime(detail.reportedAt)}</Fact>
				<Fact term="Reported by">
					{detail.omittedReporters
						? `${reporters} and ${detail.omittedReporters} more`
						: reporters}
				</Fact>
				{detail.autoDisregardAt !== null ? (
					<Fact term="Closed automatically if not reviewed by">
						{formatTime(detail.autoDisregardAt)}
					</Fact>
				) : null}
				{detail.closed ? (
					<Fact term="Closed">
						{formatTime(detail.closed.at)}
						{detail.closed.by ? ` by ${formatPerson(detail.closed.by)}` : ""}
					</Fact>
				) : null}
			</dl>
			<section className="grid gap-2 [&_li]:grid [&_li]:gap-0.5 [&_li]:rounded-lg [&_li]:bg-card [&_li]:shadow-[inset_0_0_0_1px_var(--border)] [&_li]:px-5 [&_li]:py-3.5 [&_li]:text-[15.5px] [&_li>small]:text-[14.5px] [&_li>small]:text-muted-foreground [&_li>span]:text-[16px] [&_li>span]:font-semibold [&_ul]:grid [&_ul]:gap-2 [&>h3]:text-[14px] [&>h3]:font-bold [&>h3]:tracking-[0.05em] [&>h3]:text-muted-foreground [&>h3]:uppercase">
				<h3>Messages</h3>
				<ul className="!list-none !pl-0">
					{detail.messages.map(message => (
						<li
							key={message.which}
							className="grid gap-1 rounded-lg bg-card px-5 py-4 [&>small]:text-[14.5px] [&>small]:text-muted-foreground [&>span]:text-[16px] [&>span]:font-semibold [&>span]:text-foreground"
						>
							<ReportedMessage
								message={message}
								text={shown?.messages.find(
									entry => entry.which === message.which
								)}
							/>
						</li>
					))}
				</ul>
			</section>
			{shown?.reason ? (
				<section className="grid gap-2 [&_li]:grid [&_li]:gap-0.5 [&_li]:rounded-lg [&_li]:bg-card [&_li]:shadow-[inset_0_0_0_1px_var(--border)] [&_li]:px-5 [&_li]:py-3.5 [&_li]:text-[15.5px] [&_li>small]:text-[14.5px] [&_li>small]:text-muted-foreground [&_li>span]:text-[16px] [&_li>span]:font-semibold [&_ul]:grid [&_ul]:gap-2 [&>h3]:text-[14px] [&>h3]:font-bold [&>h3]:tracking-[0.05em] [&>h3]:text-muted-foreground [&>h3]:uppercase">
					<h3>Why it was reported</h3>
					<p className="rounded-md bg-secondary/60 px-4 py-3 text-[15.5px] break-words whitespace-pre-wrap">
						{shown.reason}
					</p>
				</section>
			) : null}
		</div>
	);
}

/**
 * One of a report's messages, without anything it says.
 */
function ReportedMessage({
	message,
	text
}: {
	/**
	 * The message.
	 */
	readonly message: DashboardReportedMessage;
	/**
	 * What the viewer was sent of its text, once they asked.
	 */
	readonly text?: DashboardReportedText;
}) {
	const details = [
		message.author ? `by ${formatPerson(message.author)}` : null,
		message.postedAt !== null ? formatTime(message.postedAt) : null,
		message.attachments
			? `${message.attachments} ${message.attachments === 1 ? "attachment" : "attachments"}`
			: null,
		message.editedAt !== null ? `edited ${formatTime(message.editedAt)}` : null
	].filter(detail => detail !== null);

	return (
		<>
			<span>
				{message.which === "original"
					? "Reported message"
					: "The message it replied to"}
			</span>
			<small>{details.join(", ")}</small>
			<small>
				<a
					href={message.url}
					target="_blank"
					rel="noopener noreferrer"
					className="font-semibold text-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white"
				>
					Jump to message
					<ExternalLink
						aria-hidden="true"
						className="ml-1 inline size-3.5 align-[-2px]"
					/>
				</a>{" "}
				in {formatChannel(message.channel)}
			</small>
			{message.deletion ? (
				<small>
					{message.deletion.text}
					{message.deletion.by ? ` (${formatPerson(message.deletion.by)})` : ""}
				</small>
			) : null}
			{text?.hidden ? <small>{HIDDEN_TEXT[text.hidden]}</small> : null}
			{text && !text.hidden ? (
				<p className="rounded-md bg-secondary/60 px-4 py-3 text-[15.5px] break-words whitespace-pre-wrap">
					{text.text || "No text."}
				</p>
			) : null}
			{text?.editedText ? (
				<>
					<small className="mt-1">Latest edit</small>
					<p className="rounded-md bg-secondary/60 px-4 py-3 text-[15.5px] break-words whitespace-pre-wrap">
						{text.editedText}
					</p>
				</>
			) : null}
		</>
	);
}

/**
 * Lays out a ban request.
 */
function BanRequestDetails({
	guildId,
	detail,
	onChanged
}: {
	/**
	 * The server.
	 */
	readonly guildId: string;
	/**
	 * The request.
	 */
	readonly detail: DashboardBanRequestDetail;
	/**
	 * Hears that the request changed.
	 */
	readonly onChanged: () => void;
}) {
	return (
		<div className="grid gap-6">
			<ReviewLink url={detail.reviewUrl} label="View ban request in Discord" />
			<BanRequestReview guildId={guildId} detail={detail} onChanged={onChanged} />
			<dl className="grid gap-2.5 rounded-lg bg-card px-5 py-4">
				<Fact term="Member to ban">
					{formatPerson(detail.member)}
					<span className="mt-2 flex">
						<Button size="sm" variant="secondary" className="rounded-md" asChild>
							<Link
								to="/moderation/$guildId/members"
								params={{ guildId }}
								search={{ member: detail.member.id }}
							>
								View member profile
							</Link>
						</Button>
					</span>
				</Fact>
				<Fact term="Status">{BAN_REQUEST_STATUS_NAMES[detail.status]}</Fact>
				<Fact term="Requested by">{formatPerson(detail.requestedBy)}</Fact>
				<Fact term="Requested">{formatTime(detail.requestedAt)}</Fact>
				<Fact term="Ban length">
					{detail.banEndsAt === null
						? "Permanent"
						: `Until ${formatTime(detail.banEndsAt)}`}
				</Fact>
				{detail.isTimedOut ? (
					<Fact term="Until it's reviewed">Timed out by Repaint</Fact>
				) : null}
				{detail.closed ? (
					<Fact term="Closed">
						{formatTime(detail.closed.at)}
						{detail.closed.by ? ` by ${formatPerson(detail.closed.by)}` : ""}
					</Fact>
				) : null}
			</dl>
			<section className="grid gap-2 [&_li]:grid [&_li]:gap-0.5 [&_li]:rounded-lg [&_li]:bg-card [&_li]:shadow-[inset_0_0_0_1px_var(--border)] [&_li]:px-5 [&_li]:py-3.5 [&_li]:text-[15.5px] [&_li>small]:text-[14.5px] [&_li>small]:text-muted-foreground [&_li>span]:text-[16px] [&_li>span]:font-semibold [&_ul]:grid [&_ul]:gap-2 [&>h3]:text-[14px] [&>h3]:font-bold [&>h3]:tracking-[0.05em] [&>h3]:text-muted-foreground [&>h3]:uppercase">
				<h3>Reason</h3>
				<p className="rounded-md bg-secondary/60 px-4 py-3 text-[15.5px] break-words whitespace-pre-wrap">
					{detail.reason ?? "No reason given."}
				</p>
			</section>
			{detail.closed?.reason ? (
				<section className="grid gap-2 [&_li]:grid [&_li]:gap-0.5 [&_li]:rounded-lg [&_li]:bg-card [&_li]:shadow-[inset_0_0_0_1px_var(--border)] [&_li]:px-5 [&_li]:py-3.5 [&_li]:text-[15.5px] [&_li>small]:text-[14.5px] [&_li>small]:text-muted-foreground [&_li>span]:text-[16px] [&_li>span]:font-semibold [&_ul]:grid [&_ul]:gap-2 [&>h3]:text-[14px] [&>h3]:font-bold [&>h3]:tracking-[0.05em] [&>h3]:text-muted-foreground [&>h3]:uppercase">
					<h3>Reviewer&apos;s reason</h3>
					<p className="rounded-md bg-secondary/60 px-4 py-3 text-[15.5px] break-words whitespace-pre-wrap">
						{detail.closed.reason}
					</p>
				</section>
			) : null}
		</div>
	);
}

/**
 * Links a record's review message in Discord, or says it has none.
 */
function ReviewLink({
	url,
	label
}: {
	/**
	 * The review message's link.
	 */
	readonly url: string | null;
	/**
	 * What the link says.
	 */
	readonly label: string;
}) {
	return (
		<p className="text-[15.5px] text-muted-foreground">
			{url ? (
				<a
					href={url}
					target="_blank"
					rel="noopener noreferrer"
					className="font-semibold text-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white"
				>
					{label}
					<ExternalLink
						aria-hidden="true"
						className="ml-1.5 inline size-4 align-[-2px]"
					/>
				</a>
			) : (
				"No review message was posted in Discord."
			)}
		</p>
	);
}

/**
 * One fact about a record.
 */
function Fact({
	term,
	children
}: {
	/**
	 * What the fact is.
	 */
	readonly term: string;
	/**
	 * The fact.
	 */
	readonly children: ReactNode;
}) {
	return (
		<div className="grid grid-cols-[minmax(0,220px)_minmax(0,1fr)] gap-4 text-[15.5px] max-sm:grid-cols-1 max-sm:gap-0.5">
			<dt className="text-muted-foreground">{term}</dt>
			<dd className="min-w-0 wrap-anywhere">{children}</dd>
		</div>
	);
}
