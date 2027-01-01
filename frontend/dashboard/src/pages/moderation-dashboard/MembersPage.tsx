import { Link, getRouteApi, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
	MEMBER_SECTIONS,
	type DashboardHiddenSection,
	type DashboardMember,
	type DashboardMemberContent,
	type DashboardMemberSection,
	type DashboardPerson
} from "@repaint/dashboard-contracts";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { formatChannel, formatPerson, formatTime } from "@/lib/ModerationDashboard";
import { useNames } from "@/lib/Names";
import type { MemberSearch } from "@/lib/ModerationDashboard";
import { findMembers, loadMember } from "@/server/ModerationDashboard";
import { Empty, Section, Segmented, Fold } from "./Controls";
import { EvidenceContent } from "./EvidencePage";
import { AgeConfirmationDialog, useAgeConfirmation } from "./AgeConfirmation";
import { QueueRow } from "./CasesPage";
import { CaseDialog } from "./CaseView";
import { SignalRow } from "./LivePage";

/**
 * The moderation dashboard's route, which holds the session's token for changes.
 */
const MODERATION_ROUTE = getRouteApi("/_app/moderation/$guildId");

/**
 * What each section is called.
 */
const SECTION_NAMES: Readonly<Record<DashboardMemberSection, string>> = {
	cases: "Cases",
	signals: "Signals",
	infractions: "Infractions",
	notes: "Notes",
	names: "Names",
	links: "Linked accounts"
};

/**
 * What an empty section says.
 */
const EMPTY_SECTIONS: Readonly<Record<DashboardMemberSection, string>> = {
	cases: "No case is kept about them.",
	signals: "No signal is kept about them.",
	infractions: "They have no infractions.",
	notes: "Nobody has left a note about them.",
	names: "No name of theirs has been kept.",
	links: "No account is linked to theirs in a channel you can read."
};

/**
 * Why a section isn't shown, in words.
 */
const HIDDEN_SECTIONS: Readonly<Record<DashboardHiddenSection, string>> = {
	infractions: "Infractions show to those who could run /inspect-infraction in Discord.",
	notes: "Notes show to those who could run /note in Discord.",
	unconfirmed:
		"Names can be as bad as anything flagged, so they show only once you've confirmed your age."
};

/**
 * Properties for the Members page.
 */
interface MembersPageProps {
	/** The server. */
	readonly guildId: string;

	/** The member, section, page, and open case. */
	readonly search: MemberSearch;
}

/**
 * The Members page: find one member, in the server or gone, and see what the server keeps about
 * them, a section at a time. A case opens in the same dialog as in Cases. Nothing else on the page
 * changes anything.
 *
 * @param props The server and address.
 * @returns The page.
 */
export function MembersPage({ guildId, search }: MembersPageProps) {
	const load = useServerFn(loadMember);
	const navigate = useNavigate({ from: "/moderation/$guildId/members" });
	const section = search.section ?? "cases";
	const page = search.page ?? 1;
	const [loaded, setMember] = useState<DashboardMember | null>(null);
	const member = useNames(guildId, loaded);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [reloads, setReloads] = useState(0);
	const request = useRef(0);

	useEffect(() => {
		const current = ++request.current;

		if (!search.member) {
			setMember(null);
			setLoading(false);
			return;
		}

		setLoading(true);
		setError(null);
		load({ data: { guildId, query: { memberId: search.member, section, page } } })
			.then(result => {
				if (current === request.current) setMember(result);
			})
			.catch((failure: unknown) => {
				if (current === request.current)
					setError(
						failure instanceof Error
							? failure.message
							: "Could not load the member."
					);
			})
			.finally(() => {
				if (current === request.current) setLoading(false);
			});
	}, [guildId, search.member, section, page, reloads]);

	const update = (changes: Partial<MemberSearch>) =>
		void navigate({
			search: previous => ({ ...previous, ...changes }),
			replace: true,
			resetScroll: false
		});

	// A page read for another member isn't shown while the new one loads.
	const shown = member && member.person.id === search.member ? member : null;

	return (
		<>
			<Finder guildId={guildId} />
			<Fold>
				{error ? (
					<p
						role="alert"
						className="rounded-lg bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in"
					>
						{error}
					</p>
				) : null}
			</Fold>
			{!search.member ? (
				<Empty>
					Find a member by name, ID, or mention. Someone who left is found by their
					ID.
				</Empty>
			) : shown ? (
				<Section
					title={formatPerson(shown.person)}
					isName
					counter={
						<span className="text-[15px] text-subtle">{shown.person.id}</span>
					}
				>
					<p className="ml-1 text-[15px] text-muted-foreground">
						{describeMember(shown)}
					</p>
					<Segmented
						label="Section"
						value={section}
						options={MEMBER_SECTIONS.map(name => ({
							value: name,
							label:
								shown.counts[name] === null
									? SECTION_NAMES[name]
									: `${SECTION_NAMES[name]} ${shown.counts[name]}`
						}))}
						onChange={value =>
							update({
								section: MEMBER_SECTIONS.find(name => name === value),
								page: undefined
							})
						}
					/>
					{/* A new section's entries fade in once they've arrived. */}
					<div
						key={shown.content.section}
						className="grid gap-2 duration-200 animate-in fade-in"
					>
						<SectionContent
							guildId={guildId}
							member={shown}
							loading={loading}
							onCase={caseId => update({ case: caseId })}
							onPage={next => update({ page: next > 1 ? next : undefined })}
							onReload={() => setReloads(count => count + 1)}
						/>
					</div>
				</Section>
			) : loading ? (
				<Skeleton className="h-64 rounded-lg bg-card" />
			) : null}
			{search.case ? (
				<CaseDialog
					guildId={guildId}
					caseId={search.case}
					onMember={memberId =>
						update({
							member: memberId,
							section: undefined,
							page: undefined,
							case: undefined
						})
					}
					onChanged={() => setReloads(count => count + 1)}
					onClose={() => update({ case: undefined })}
				/>
			) : null}
		</>
	);
}

/**
 * Finds members by name, ID, or mention, and offers each found.
 *
 * @param props The server.
 * @returns The finder.
 */
function Finder({ guildId }: { readonly guildId: string }) {
	const find = useServerFn(findMembers);
	const { csrfToken } = MODERATION_ROUTE.useLoaderData();
	const [text, setText] = useState("");
	const [found, setFound] = useState<readonly DashboardPerson[] | null>(null);
	const [failure, setFailure] = useState<string | null>(null);
	const [isAsking, setAsking] = useState(false);

	const submit = async (event: FormEvent) => {
		event.preventDefault();

		const search = text.trim();

		if (!search || isAsking) return;

		setAsking(true);
		setFailure(null);
		try {
			setFound(await find({ data: { guildId, csrfToken, search } }));
		} catch (error) {
			setFound(null);
			setFailure(error instanceof Error ? error.message : "Could not search the members.");
		} finally {
			setAsking(false);
		}
	};

	return (
		<Section title="Find a member">
			<form
				className="mb-3 flex items-center gap-2"
				onSubmit={event => void submit(event)}
			>
				<input
					type="text"
					className="h-10 w-80 min-w-0 rounded-sm max-sm:flex-1 bg-secondary px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring"
					aria-label="Name, ID, or mention"
					placeholder="Name, ID, or mention"
					value={text}
					maxLength={64}
					onChange={event => setText(event.target.value)}
				/>
				<Button
					type="submit"
					className="rounded-md"
					disabled={isAsking}
					aria-busy={isAsking}
				>
					{isAsking ? "Finding…" : "Find"}
				</Button>
			</form>
			<Fold>
				{failure ? (
					<p
						role="alert"
						className="rounded-lg bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in"
					>
						{failure}
					</p>
				) : null}
			</Fold>
			{found ? (
				found.length ? (
					<div className="grid gap-2 duration-200 animate-in fade-in">
						{found.map(person => (
							<Link
								key={person.id}
								className="flex items-center gap-4 rounded-lg bg-card px-5 py-3.5 duration-200 animate-in fade-in fill-mode-backwards transition-colors duration-150 hover:bg-secondary"
								to="/moderation/$guildId/members"
								params={{ guildId }}
								search={{ member: person.id }}
								onClick={() => setFound(null)}
							>
								<span className="grid min-w-0 flex-1 gap-0.5 [&>span]:wrap-anywhere [&>span]:text-[15px] [&>span]:text-muted-foreground [&>strong]:wrap-anywhere sm:[&>strong]:truncate [&>strong]:text-[16.5px] [&>strong]:font-semibold">
									<strong>{formatPerson(person)}</strong>
									<span>{person.id}</span>
								</span>
							</Link>
						))}
					</div>
				) : (
					<Empty>Nobody was found.</Empty>
				)
			) : null}
		</Section>
	);
}

/**
 * The open section of a member's page, a page at a time.
 *
 * @param props The member's page, and what changing it does.
 * @returns The section.
 */
function SectionContent({
	guildId,
	member,
	loading,
	onCase,
	onPage,
	onReload
}: {
	/** The server. */
	readonly guildId: string;
	/** The member's page. */
	readonly member: DashboardMember;
	/** Whether it's being read again. */
	readonly loading: boolean;
	/** Opens a case. */
	readonly onCase: (caseId: number) => void;
	/** Shows another page. */
	readonly onPage: (page: number) => void;
	/** Reads the page again. */
	readonly onReload: () => void;
}) {
	const { content } = member;

	if (content.section === "hidden")
		return (
			<>
				<Empty>{HIDDEN_SECTIONS[content.why]}</Empty>
				{content.why === "unconfirmed" ? (
					<ShowNames guildId={guildId} onConfirmed={onReload} />
				) : null}
			</>
		);

	const total = member.counts[content.section] ?? 0;
	const pages = Math.max(1, Math.ceil(total / member.pageSize));

	return (
		<>
			<div
				className="grid grid-cols-[minmax(0,1fr)] gap-2 transition-opacity duration-200 aria-busy:opacity-60"
				aria-busy={loading}
			>
				{content.items.length ? (
					<Entries guildId={guildId} content={content} onCase={onCase} />
				) : (
					<p className="rounded-lg bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
						{EMPTY_SECTIONS[content.section]}
					</p>
				)}
			</div>
			{pages > 1 ? (
				<nav
					className="mt-1 flex items-center justify-end gap-3 text-[15px] text-muted-foreground"
					aria-label="Pages"
				>
					<Button
						variant="secondary"
						className="rounded-md"
						disabled={loading || member.page <= 1}
						onClick={() => onPage(member.page - 1)}
					>
						Previous
					</Button>
					<span>
						Page {member.page} of {pages}
					</span>
					<Button
						variant="secondary"
						className="rounded-md"
						disabled={loading || member.page >= pages}
						onClick={() => onPage(member.page + 1)}
					>
						Next
					</Button>
				</nav>
			) : null}
		</>
	);
}

/**
 * Offers to confirm the viewer's age, which names are shown behind.
 *
 * @param props The server, and what follows the confirmation.
 * @returns The button, and the dialog once asked.
 */
function ShowNames({
	guildId,
	onConfirmed
}: {
	/** The server. */
	readonly guildId: string;
	/** Reads the page again once confirmed. */
	readonly onConfirmed: () => void;
}) {
	const { csrfToken } = MODERATION_ROUTE.useLoaderData();
	const age = useAgeConfirmation();
	const [isAsking, setAsking] = useState(false);

	return (
		<>
			<Button
				variant="secondary"
				className="rounded-md"
				onClick={() => (age.confirmedAt ? onConfirmed() : setAsking(true))}
			>
				Show names
			</Button>
			{isAsking ? (
				<AgeConfirmationDialog
					guildId={guildId}
					csrfToken={csrfToken}
					onConfirmed={confirmedAt => {
						age.setConfirmedAt(confirmedAt);
						setAsking(false);
						onConfirmed();
					}}
					onClose={() => setAsking(false)}
				/>
			) : null}
		</>
	);
}

/**
 * The entries of a section.
 *
 * @param props The server, the section, and what opening a case does.
 * @returns The entries.
 */
function Entries({
	guildId,
	content,
	onCase
}: {
	/** The server. */
	readonly guildId: string;
	/** The section. */
	readonly content: Exclude<DashboardMemberContent, { readonly section: "hidden" }>;
	/** Opens a case. */
	readonly onCase: (caseId: number) => void;
}) {
	switch (content.section) {
		case "cases":
			return content.items.map(item => (
				<button
					key={item.id}
					type="button"
					className="flex w-full items-center gap-x-4 gap-y-1 max-sm:flex-wrap rounded-lg bg-card px-5 py-3.5 duration-200 animate-in fade-in fill-mode-backwards text-left transition-colors duration-150 hover:bg-secondary"
					aria-haspopup="dialog"
					onClick={() => onCase(item.id)}
				>
					<QueueRow item={{ ...item, kind: "case" }} showsStatus />
				</button>
			));
		case "signals":
			return content.items.map(signal => (
				<div
					key={signal.id}
					className="flex items-center gap-x-4 gap-y-1.5 rounded-lg bg-card px-5 py-3.5 duration-200 animate-in fade-in fill-mode-backwards max-sm:flex-wrap max-sm:px-4"
				>
					<SignalRow signal={signal} />
				</div>
			));
		case "infractions":
			return content.items.map(infraction => (
				<Entry
					key={infraction.id}
					title={infraction.action}
					details={[
						infraction.reason,
						`By ${formatPerson(infraction.by)}`,
						infraction.expiresAt === null
							? null
							: `Until ${formatTime(infraction.expiresAt)}`
					]}
					at={infraction.at}
				>
					{infraction.evidence.length ? (
						<div className="mt-1.5 grid gap-1.5 border-l-2 border-line pl-3">
							{infraction.evidence.map(evidence => (
								<EvidenceContent key={evidence.id} evidence={evidence} />
							))}
							<Link
								className="text-[14.5px] font-semibold text-muted-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:text-foreground hover:decoration-white"
								to="/moderation/$guildId/evidence"
								params={{ guildId }}
								search={{ infraction: infraction.id }}
							>
								See on the Evidence page
							</Link>
						</div>
					) : null}
				</Entry>
			));
		case "notes":
			return content.items.map(note => (
				<Entry
					key={note.id}
					title={
						<span className="font-normal break-words whitespace-pre-wrap">
							{note.content}
						</span>
					}
					details={[
						`By ${formatPerson(note.by)}`,
						note.editedAt === null ? null : "Edited"
					]}
					at={note.at}
				/>
			));
		case "names":
			return content.items.map(name => (
				<Entry
					key={name.id}
					title={
						<span className="font-normal break-words whitespace-pre-wrap">
							{name.value}
						</span>
					}
					details={[`${name.surface}, first seen`]}
					at={name.firstSeenAt}
				/>
			));
		case "links":
			return content.items.map(link => (
				<Entry
					key={link.id}
					title={
						<Link
							className="font-semibold text-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white"
							to="/moderation/$guildId/members"
							params={{ guildId }}
							search={{ member: link.account.id }}
						>
							{formatPerson(link.account)}
						</Link>
					}
					details={[
						link.isBanned ? "Banned here" : null,
						link.pattern,
						<a
							key="message"
							className="font-semibold text-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white"
							href={link.messageUrl}
							rel="noreferrer"
							target="_blank"
						>
							Matched in {formatChannel(link.channel)}
						</a>
					]}
					at={link.linkedAt}
				/>
			));
	}
}

/**
 * One entry of a section: what it is, details, and when.
 *
 * @param props The entry.
 * @returns The entry.
 */
function Entry({
	title,
	details,
	at,
	children
}: {
	/** What it is. */
	readonly title: ReactNode;
	/** Details, any null left out. */
	readonly details: readonly ReactNode[];
	/** When. */
	readonly at: number;
	/** More, under the details, such as an infraction's evidence. */
	readonly children?: ReactNode;
}) {
	const shown = details.filter(detail => detail !== null && detail !== "");

	return (
		<div className="flex items-center gap-x-4 gap-y-1.5 rounded-lg bg-card px-5 py-3.5 duration-200 animate-in fade-in fill-mode-backwards max-sm:flex-wrap max-sm:px-4">
			<span className="grid min-w-0 flex-1 gap-0.5 [&>span]:wrap-anywhere [&>span]:text-[15px] [&>span]:text-muted-foreground [&>strong]:wrap-anywhere sm:[&>strong]:truncate [&>strong]:text-[16.5px] [&>strong]:font-semibold">
				<strong>{title}</strong>
				{shown.length ? (
					<span>
						{shown.map((detail, index) => (
							<span key={index}>
								{index ? ", " : null}
								{detail}
							</span>
						))}
					</span>
				) : null}
				{children}
			</span>
			<span className="shrink-0 self-start text-[14.5px] text-subtle">
				<time dateTime={new Date(at).toISOString()}>{formatTime(at)}</time>
			</span>
		</div>
	);
}

/**
 * Says when a member's account was made, whether they're in the server, and their open cases.
 *
 * @param member The member's page.
 * @returns The sentence.
 */
function describeMember(member: DashboardMember): string {
	const joined = !member.isMember
		? "Not in the server."
		: member.joinedAt === null
			? "In the server."
			: `Joined ${formatTime(member.joinedAt)}.`;
	const open = `${member.openCases} open ${member.openCases === 1 ? "case" : "cases"}.`;

	return `Account made ${formatTime(member.createdAt)}. ${joined} ${open}`;
}
