/**
 * Allows Discord's HTTP(S) links while excluding script URLs and embedded credentials.
 * Media sources still use the shared HTTPS-only validator.
 *
 * @param value - The archived navigation target, or an absent value.
 * @returns A normalized browser link, or null for an unsupported or malformed URL.
 */
export function safeLink(value: string | null | undefined): string | null {
	if (!value) return null;

	try {
		const url = new URL(value);
		return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
			? url.href
			: null;
	} catch {
		return null;
	}
}
