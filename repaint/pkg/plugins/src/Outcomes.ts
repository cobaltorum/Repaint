import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Where a case an app's signals are in stands. `closed_by_flow` is closed without review, its
 * flow's own actions standing; `moved` went to another flow as a new case.
 */
export type PluginCaseStatus =
	"open" | "confirmed" | "dismissed" | "closed_by_flow" | "expired" | "moved";

/**
 * What a notice says happened to a case.
 */
export type PluginNoticeEvent = "opened" | Exclude<PluginCaseStatus, "open">;

/**
 * A case an app's signals are in. Nothing names a moderator or a flow, gives a score, or holds
 * anything of anyone else's signals.
 */
export interface PluginCase {
	/** The case's ID, counted per server. */
	readonly case: number;

	/** The member it's about. */
	readonly member: string | null;

	/** Where it stands. */
	readonly status: PluginCaseStatus;

	/** When it last changed, in ISO 8601. */
	readonly updated_at: string;

	/** The case it moved to, where it moved. */
	readonly to?: number;

	/** The retry keys of the app's signals in it, up to 50. */
	readonly keys: readonly string[];

	/** Set where there are more keys than are listed. */
	readonly more?: boolean;
}

/**
 * The answer to `GET /v1/cases`.
 */
export interface PluginCasePage {
	/** The cases, oldest change first. */
	readonly cases: readonly PluginCase[];

	/** Pass as `after` for what changed since. The same where nothing is left. */
	readonly next: string | null;
}

/**
 * The body of a notice sent to an app's webhook.
 */
export interface PluginNoticePayload extends Omit<PluginCase, "updated_at"> {
	/**
	 * A number that grows with each change in the server. Notices can arrive out of order, so
	 * apply one only where it's the newest seen for its case.
	 */
	readonly id: number;

	/** What happened. */
	readonly event: PluginNoticeEvent;

	/** When, in ISO 8601. */
	readonly at: string;
}

/**
 * The header a notice's time of sending is in, in seconds.
 */
export const TIMESTAMP_HEADER = "Repaint-Timestamp";

/**
 * The header a notice's signature is in.
 */
export const SIGNATURE_HEADER = "Repaint-Signature";

/**
 * How far a notice's timestamp may be from the receiver's clock, in seconds.
 */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/**
 * Signs a notice.
 *
 * @param secret The webhook's signing secret.
 * @param timestamp The time of sending, in seconds.
 * @param body The body exactly as sent.
 * @returns The signature.
 */
export function signNotice(secret: string, timestamp: number, body: string): string {
	return `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/**
 * Checks that a notice is Repaint's and fresh.
 *
 * @param secret The webhook's signing secret.
 * @param headers The notice's timestamp and signature headers.
 * @param body The body exactly as received.
 * @param now The receiver's time, in seconds.
 * @returns Whether it is.
 */
export function verifyNotice(
	secret: string,
	headers: { readonly timestamp: string; readonly signature: string },
	body: string,
	now: number
): boolean {
	const timestamp = Number(headers.timestamp);

	if (!Number.isInteger(timestamp) || Math.abs(now - timestamp) > SIGNATURE_TOLERANCE_SECONDS)
		return false;

	const expected = Buffer.from(signNotice(secret, timestamp, body));
	const given = Buffer.from(headers.signature);

	return given.length === expected.length && timingSafeEqual(given, expected);
}
