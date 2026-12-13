import type { DashboardQueueKind } from "@repaint/dashboard-contracts";
import type { OpenRecordSearch } from "@/lib/ModerationDashboard";
import { CaseDialog } from "./CaseView";
import { BanRequestDialog, ReportDialog } from "./RecordViews";

/**
 * Where an open record of each kind is kept in the page's address.
 */
export const OPEN_KEYS = { case: "case", report: "report", ban_request: "request" } as const;

/**
 * Nothing open, as the page's address holds it.
 */
export const NOTHING_OPEN: Required<Record<keyof OpenRecordSearch, undefined>> = {
	case: undefined,
	report: undefined,
	request: undefined
};

/**
 * The address change that opens one record, closing any other.
 *
 * @param kind What it is.
 * @param id Its ID.
 * @returns The change to the page's search.
 */
export function openRecord(kind: DashboardQueueKind, id: string): OpenRecordSearch {
	return { ...NOTHING_OPEN, [OPEN_KEYS[kind]]: id };
}

/**
 * Shows the case, member report, or ban request a page's address has open, over that page, so
 * opening one never leaves the page it was opened from.
 */
export function OpenRecordDialogs({
	guildId,
	search,
	onClose,
	onMember,
	onChanged = () => undefined
}: {
	/** The server. */
	readonly guildId: string;

	/** The page's address. */
	readonly search: OpenRecordSearch;

	/** Closes the open record. */
	readonly onClose: () => void;

	/** Lists every case about a member. */
	readonly onMember: (memberId: string) => void;

	/** Hears that the open record changed, so the page behind it can read again. */
	readonly onChanged?: () => void;
}) {
	if (search.case)
		return (
			<CaseDialog
				guildId={guildId}
				caseId={search.case}
				onMember={onMember}
				onChanged={onChanged}
				onClose={onClose}
			/>
		);
	if (search.report)
		return (
			<ReportDialog
				guildId={guildId}
				id={search.report}
				onChanged={onChanged}
				onClose={onClose}
			/>
		);
	if (search.request)
		return (
			<BanRequestDialog
				guildId={guildId}
				id={search.request}
				onChanged={onChanged}
				onClose={onClose}
			/>
		);

	return null;
}
