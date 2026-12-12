/**
 * What a viewer confirms before the dashboard shows them flagged content. The dashboard shows this
 * wording and the bot records which version was confirmed, so both read it from here. Raise the
 * version whenever the wording's meaning changes, and everyone is asked again.
 */
export const AGE_CONFIRMATION_WORDING = {
	version: 1,
	title: "Confirm you're 18 or older",
	paragraphs: [
		"Flagged content can include adult and disturbing material. To see it in the dashboard, confirm that you're 18 or older.",
		"Repaint saves that you confirmed, with your Discord account's ID and the time. It doesn't ask for your date of birth. Your confirmation counts in every server where you moderate, and you can withdraw it at any time."
	],
	confirm: "I'm 18 or older"
} as const;

/**
 * A viewer's own age confirmation.
 */
export interface DashboardAgeConfirmation {
	/** When they confirmed the wording as it is now, in milliseconds since 1970, or null. */
	readonly confirmedAt: number | null;
}
