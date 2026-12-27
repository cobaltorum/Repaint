import { Link, getRouteApi } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useState, type ReactNode } from "react";
import type {
	DashboardAccountLink,
	DashboardCaseDetail,
	DashboardCaseSignal,
	DashboardReviewPlan,
	DashboardSignalContent
} from "@repaint/dashboard-contracts";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/Button";
import {
	SOURCE_NAMES,
	STATUS_NAMES,
	formatChannel,
	formatPerson,
	formatSubject,
	formatTime
} from "@/lib/ModerationDashboard";
import { useNames } from "@/lib/Names";
import {
	loadCase,
	loadCaseContent,
	loadReviewPlan,
	removeAccountLink
} from "@/server/ModerationDashboard";
import { BusyLabel, Modal, Fold } from "./Controls";
import { AgeConfirmationDialog, useAgeConfirmation } from "./AgeConfirmation";
import { ReviewPanel } from "./ReviewPanel";

/**
 * The moderation dashboard's route, which holds the session's token for changes.
 */
const MODERATION_ROUTE = getRouteApi("/_app/moderation/$guildId");

/**
 * Why a viewer isn't shown a signal's text, in words.
 */
const HIDDEN_TEXT: Record<NonNullable<DashboardSignalContent["hidden"]>, string> = {
	withheld: "Its text can't be shown to anyone.",
	no_access: "Its text is hidden because you can't see the channel it was posted in.",
	removed: "Its text has expired."
};

/**
 * Where showing a case's flagged text stands.
 */
type ContentState =
	| { readonly status: "hidden" }
	| { readonly status: "loading" }
	| { readonly status: "asking" }
	| { readonly status: "shown"; readonly signals: ReadonlyMap<number, DashboardSignalContent> }
	| { readonly status: "failed"; readonly message: string };

/** Properties for a case's dialog. */
interface CaseDialogProps {
	/** The server. */
	readonly guildId: string;

	/** The case. */
	readonly caseId: number;

	/** Lists every case about a member. */
	readonly onMember: (memberId: string) => void;

	/** Hears that the case changed, so the list behind it is read again. */
	readonly onChanged: () => void;

	/** Closes the dialog. */
	readonly onClose: () => void;
}

/**
 * Shows one case: who it's about, its signals, what wasn't checked, what its flow proposed or did,
 * and its history. Its flagged text is shown only when asked for, to a viewer who has confirmed
 * their age. It's reviewed from its alert in Discord.
 */
export function CaseDialog({ guildId, caseId, onMember, onChanged, onClose }: CaseDialogProps) {
	const load = useServerFn(loadCase);
	const readPlan = useServerFn(loadReviewPlan);
	const [loaded, setDetail] = useState<DashboardCaseDetail | null>(null);
	const detail = useNames(guildId, loaded);
	const [plan, setPlan] = useState<DashboardReviewPlan | null>(null);
	const [state, setState] = useState<"loading" | "ready" | "missing" | "failed">("loading");
	const [error, setError] = useState<string | null>(null);
	const [reads, setReads] = useState(0);

	useEffect(() => {
		let isCurrent = true;
		if (!reads) setState("loading");
		// Read together and shown together, so the dialog doesn't grow a piece at a time.
		Promise.all([
			load({ data: { guildId, caseId } }),
			readPlan({ data: { guildId, caseId } })
		])
			.then(([result, reviewPlan]) => {
				if (!isCurrent) return;
				setDetail(result);
				setPlan(reviewPlan);
				setState(result ? "ready" : "missing");
			})
			.catch((failure: unknown) => {
				if (!isCurrent) return;
				setError(
					failure instanceof Error ? failure.message : "Could not load the case."
				);
				setState("failed");
			});
		return () => {
			isCurrent = false;
		};
	}, [guildId, caseId, reads]);

	return (
		<Modal title={detail ? `${detail.flowName} case` : "Case"} size="lg" onClose={onClose}>
			{state === "loading" ? <DialogLoading /> : null}
			{state === "missing" ? (
				<p className="text-[15.5px] text-muted-foreground">
					This case no longer exists. Cleanup may have removed it.
				</p>
			) : null}
			<Fold>
				{state === "failed" ? (
					<p role="alert" className="text-[15px] text-destructive">
						{error}
					</p>
				) : null}
			</Fold>
			{detail && plan && state === "ready" ? (
				<CaseDetails
					guildId={guildId}
					detail={detail}
					plan={plan}
					onMember={onMember}
					onRead={() => setReads(count => count + 1)}
					onChanged={() => {
						setReads(count => count + 1);
						onChanged();
					}}
				/>
			) : null}
		</Modal>
	);
}

/**
 * Lays out everything a case view shows.
 */
function CaseDetails({
	guildId,
	detail,
	plan,
	onMember,
	onRead,
	onChanged
}: {
	/**
	 * The server.
	 */
	readonly guildId: string;
	/**
	 * The case.
	 */
	readonly detail: DashboardCaseDetail;
	/**
	 * What reviewing it would do.
	 */
	readonly plan: DashboardReviewPlan;
	/**
	 * Reads the case and its plan again, as after its text was shown, which changes what confirming
	 * does.
	 */
	readonly onRead: () => void;
	/**
	 * Lists every case about a member.
	 */
	readonly onMember: (memberId: string) => void;
	/**
	 * Hears that the case changed.
	 */
	readonly onChanged: () => void;
}) {
	const member = detail.subject.member;
	const { csrfToken } = MODERATION_ROUTE.useLoaderData();
	const age = useAgeConfirmation();
	const readContent = useServerFn(loadCaseContent);
	const [content, setContent] = useState<ContentState>({ status: "hidden" });
	const hasText = detail.signals.some(signal => signal.hasText);
	const shown = content.status === "shown" ? content.signals : null;

	const showContent = async () => {
		setContent({ status: "loading" });
		try {
			const result = await readContent({ data: { guildId, caseId: detail.id } });

			if (result.status === "unconfirmed") {
				age.setConfirmedAt(null);
				setContent({ status: "asking" });
			} else if (result.status === "not_found")
				setContent({ status: "failed", message: "This case no longer exists." });
			else {
				setContent({
					status: "shown",
					signals: new Map(result.signals.map(signal => [signal.id, signal]))
				});
				onRead();
			}
		} catch (failure) {
			setContent({
				status: "failed",
				message: failure instanceof Error ? failure.message : "Could not load the text."
			});
		}
	};

	return (
		<div className="grid gap-6 duration-200 animate-in fade-in">
			<p className="text-[15.5px] text-muted-foreground">
				{detail.alertUrl ? (
					<a
						className="font-semibold text-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white"
						href={detail.alertUrl}
						target="_blank"
						rel="noopener noreferrer"
					>
						View alert in Discord
						<ExternalLink
							aria-hidden="true"
							className="ml-1.5 inline size-4 align-[-2px]"
						/>
					</a>
				) : detail.status === "Open" ? (
					"No alert was posted in Discord, because no age-restricted alert channel is set. You can review it here."
				) : (
					"No alert was posted in Discord."
				)}
			</p>
			{/* A closed case's panel only shows how the last review went. */}
			<ReviewPanel
				guildId={guildId}
				caseId={detail.id}
				csrfToken={csrfToken}
				plan={plan}
				onChanged={onChanged}
			/>
			{hasText ? (
				<p>
					{/* Stays in place once the text shows, so nothing below jumps. */}
					<Button
						variant="secondary"
						className="rounded-md"
						disabled={content.status === "loading"}
						aria-busy={content.status === "loading"}
						onClick={() =>
							shown ? setContent({ status: "hidden" }) : void showContent()
						}
					>
						<BusyLabel isBusy={content.status === "loading"}>
							{shown ? "Hide flagged text" : "Show flagged text"}
						</BusyLabel>
					</Button>
				</p>
			) : null}
			<Fold>
				{content.status === "failed" ? (
					<p role="alert" className="text-[15px] text-destructive">
						{content.message}
					</p>
				) : null}
			</Fold>
			{content.status === "asking" ? (
				<AgeConfirmationDialog
					guildId={guildId}
					csrfToken={csrfToken}
					onConfirmed={confirmedAt => {
						age.setConfirmedAt(confirmedAt);
						void showContent();
					}}
					onClose={() =>
						setContent(current =>
							current.status === "asking" ? { status: "hidden" } : current
						)
					}
				/>
			) : null}
			<dl className="grid gap-2.5 rounded-lg bg-card px-5 py-4">
				<Fact term={member ? "Member" : detail.subject.type}>
					{formatSubject(detail.subject)}
					{member ? (
						<span className="mt-2 flex flex-wrap gap-2">
							<Button
								size="sm"
								variant="secondary"
								className="rounded-md"
								onClick={() => onMember(member.id)}
							>
								See all their cases
							</Button>
							<Button
								size="sm"
								variant="secondary"
								className="rounded-md"
								asChild
							>
								<Link
									to="/moderation/$guildId/members"
									params={{ guildId }}
									search={{ member: member.id }}
								>
									View member profile
								</Link>
							</Button>
						</span>
					) : null}
				</Fact>
				<Fact term="Status">{STATUS_NAMES[detail.status]}</Fact>
				<Fact term="Score">{detail.score}</Fact>
				<Fact term="Opened">{formatTime(detail.openedAt)}</Fact>
				{detail.closedAt !== null ? (
					<Fact term="Closed">
						{formatTime(detail.closedAt)}
						{detail.closedBy
							? ` by ${detail.closedBy.person ? formatPerson(detail.closedBy.person) : detail.closedBy.label}`
							: ""}
					</Fact>
				) : null}
				{detail.closeReason ? (
					<Fact term="Closed because">{detail.closeReason}</Fact>
				) : null}
			</dl>
			<CaseList
				title="Signals"
				omitted={detail.omittedSignals}
				items={detail.signals.map(signal => ({
					id: signal.id,
					content: <SignalLine signal={signal} content={shown?.get(signal.id)} />
				}))}
			/>
			{detail.actions.length ? (
				<CaseList
					title="Flow actions"
					items={detail.actions.map(action => ({
						id: action.id,
						content: action.text
					}))}
				/>
			) : null}
			{detail.notChecked.length ? (
				<CaseList
					title="Couldn't be checked"
					items={detail.notChecked.map(line => ({ id: line, content: line }))}
				/>
			) : null}
			{detail.links.length ? (
				<LinkedAccounts
					guildId={guildId}
					csrfToken={csrfToken}
					links={detail.links}
					onChanged={onChanged}
				/>
			) : null}
			<CaseList
				title="History"
				omitted={detail.omittedEntries}
				items={detail.history.map(entry => ({
					id: entry.id,
					content: (
						<>
							<span>{entry.text}</span>
							<small>
								{entry.actor.person
									? formatPerson(entry.actor.person)
									: entry.actor.label}
								, {formatTime(entry.at)}, score {entry.score}
							</small>
						</>
					)
				}))}
			/>
		</div>
	);
}

/**
 * The accounts alt patterns linked to a case's member, where the viewer can see where each came
 * from. Removing a link changes nothing else.
 */
function LinkedAccounts({
	guildId,
	csrfToken,
	links,
	onChanged
}: {
	/**
	 * The server.
	 */
	readonly guildId: string;
	/**
	 * The viewer's token for changes.
	 */
	readonly csrfToken: string;
	/**
	 * The links.
	 */
	readonly links: readonly DashboardAccountLink[];
	/**
	 * Hears that a link was removed.
	 */
	readonly onChanged: () => void;
}) {
	const remove = useServerFn(removeAccountLink);
	const [failure, setFailure] = useState<string | null>(null);
	const [removing, setRemoving] = useState<number | null>(null);

	const removeLink = (linkId: number): void => {
		setRemoving(linkId);
		setFailure(null);
		remove({ data: { guildId, csrfToken, linkId } })
			.then(reply => (reply.done ? onChanged() : setFailure(reply.message)))
			.catch((caught: unknown) =>
				setFailure(caught instanceof Error ? caught.message : "That couldn't be done.")
			)
			.finally(() => setRemoving(null));
	};

	return (
		<section className="grid gap-2 [&_li]:grid [&_li]:gap-0.5 [&_li]:rounded-lg [&_li]:bg-card [&_li]:shadow-[inset_0_0_0_1px_var(--border)] [&_li]:px-5 [&_li]:py-3.5 [&_li]:text-[15.5px] [&_li>small]:text-[14.5px] [&_li>small]:text-muted-foreground [&_li>span]:text-[16px] [&_li>span]:font-semibold [&_ul]:grid [&_ul]:gap-2 [&>h3]:text-[14px] [&>h3]:font-bold [&>h3]:tracking-[0.05em] [&>h3]:text-muted-foreground [&>h3]:uppercase">
			<h3>Linked accounts</h3>
			<ul>
				{links.map(link => (
					<li key={link.id}>
						<span>
							{formatPerson(link.account)}
							{link.isBanned ? ", banned here" : ""}.{" "}
							<a
								className="font-semibold text-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white"
								href={link.messageUrl}
								target="_blank"
								rel="noopener noreferrer"
							>
								Matched alt pattern “{link.pattern}” in{" "}
								{formatChannel(link.channel)}
								<ExternalLink
									aria-hidden="true"
									className="ml-1.5 inline size-4 align-[-2px]"
								/>
							</a>
						</span>
						<small>
							{formatTime(link.linkedAt)}{" "}
							<button
								type="button"
								className="font-semibold text-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white"
								disabled={removing === link.id}
								onClick={() => removeLink(link.id)}
							>
								Remove link
							</button>
						</small>
					</li>
				))}
			</ul>
			<Fold>
				{failure ? (
					<p role="alert" className="text-[15px] text-destructive">
						{failure}
					</p>
				) : null}
			</Fold>
		</section>
	);
}

/**
 * Holds a record dialog's space while it loads, so it doesn't jump in size when it arrives.
 */
export function DialogLoading() {
	return (
		<div
			aria-busy="true"
			aria-label="Loading"
			className="grid min-h-[420px] content-start gap-3"
		>
			<div className="h-5 w-48 animate-pulse rounded-sm bg-card" />
			<div className="h-10 w-80 max-w-full animate-pulse rounded-md bg-card" />
			<div className="h-40 animate-pulse rounded-lg bg-card" />
		</div>
	);
}

/**
 * One fact about a case.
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

/**
 * A titled list in a case view, saying how many older entries it leaves out.
 */
function CaseList({
	title,
	items,
	omitted = 0
}: {
	/**
	 * The list's title.
	 */
	readonly title: string;
	/**
	 * Its entries.
	 */
	readonly items: readonly { readonly id: number | string; readonly content: ReactNode }[];
	/**
	 * How many older entries aren't listed.
	 */
	readonly omitted?: number;
}) {
	return (
		<section className="grid gap-2 [&_li]:grid [&_li]:gap-0.5 [&_li]:rounded-lg [&_li]:bg-card [&_li]:shadow-[inset_0_0_0_1px_var(--border)] [&_li]:px-5 [&_li]:py-3.5 [&_li]:text-[15.5px] [&_li>small]:text-[14.5px] [&_li>small]:text-muted-foreground [&_li>span]:text-[16px] [&_li>span]:font-semibold [&_ul]:grid [&_ul]:gap-2 [&>h3]:text-[14px] [&>h3]:font-bold [&>h3]:tracking-[0.05em] [&>h3]:text-muted-foreground [&>h3]:uppercase">
			<h3>{title}</h3>
			{items.length ? (
				<ul>
					{items.map(item => (
						<li key={item.id}>{item.content}</li>
					))}
				</ul>
			) : (
				<p className="text-[15.5px] text-muted-foreground">None.</p>
			)}
			{omitted > 0 ? (
				<p className="text-[15.5px] text-muted-foreground">
					{omitted} older {omitted === 1 ? "entry isn't" : "entries aren't"} listed.
				</p>
			) : null}
		</section>
	);
}

/**
 * One signal: what it found, how sure, the message it's about, and its text once shown.
 */
function SignalLine({
	signal,
	content
}: {
	/**
	 * The signal.
	 */
	readonly signal: DashboardCaseSignal;
	/**
	 * What the viewer was sent of its text, once they asked.
	 */
	readonly content?: DashboardSignalContent;
}) {
	const details = [
		SOURCE_NAMES[signal.mark.source],
		`${Math.round(signal.confidence * 100)}% confident`,
		`adds ${signal.weight} to the score`,
		...(signal.isFallback ? ["checked by the backup model"] : []),
		...(signal.isCounted ? [] : ["expired, no longer counts"])
	];

	return (
		<>
			<span>{signal.label}</span>
			{signal.line ? <small>{signal.line}</small> : null}
			<small>
				{details.join(", ")}, {formatTime(signal.observedAt)}
			</small>
			{signal.message ? (
				<small>
					<a
						className="font-semibold text-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white"
						href={signal.message.url}
						target="_blank"
						rel="noopener noreferrer"
					>
						Jump to message
						<ExternalLink
							aria-hidden="true"
							className="ml-1 inline size-3.5 align-[-2px]"
						/>
					</a>{" "}
					in {formatChannel(signal.message.channel)}
				</small>
			) : null}
			{signal.withheld.map(line => (
				<small key={line}>{line}</small>
			))}
			{signal.hasCheckedImages ? (
				<small>
					Its images passed the image check. The alert in Discord links to them.
				</small>
			) : null}
			{signal.profile ? <small>{signal.profile}</small> : null}
			{signal.readFor ? <small>{signal.readFor}</small> : null}
			{signal.resembles ? (
				<small>
					{signal.resembles.member
						? `Name looks like ${formatPerson(signal.resembles.member)}, who was banned here.`
						: "Name looks like a member banned here. Only moderators who can ban members can see who."}
				</small>
			) : null}
			{signal.flag ? (
				<small>
					Flagged by {formatPerson(signal.flag.by)}
					{signal.flag.reason ? `: ${signal.flag.reason}` : ""}
					{signal.flag.isReasonHidden
						? ". Its reason is shown only to those who can read the message's channel."
						: ""}
				</small>
			) : null}
			{content?.text ? (
				<p className="rounded-md bg-secondary/60 px-4 py-3 text-[15.5px] break-words whitespace-pre-wrap duration-200 animate-in fade-in">
					{content.text}
				</p>
			) : null}
			{content?.hidden && content.hidden !== "withheld" ? (
				<small>{HIDDEN_TEXT[content.hidden]}</small>
			) : null}
		</>
	);
}
