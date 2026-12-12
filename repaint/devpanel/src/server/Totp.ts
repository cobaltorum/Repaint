import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** How long one code lasts, in seconds. */
const STEP_SECONDS = 30;

/** How many steps either side of now a code may come from, for a clock that's slightly off. */
const DRIFT_STEPS = 1;

/** The base32 alphabet authenticator apps use. */
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * Decodes a base32 secret, ignoring spaces, case and padding.
 *
 * @param text The secret.
 * @returns Its bytes.
 * @throws Error If it holds a character base32 doesn't use.
 */
export function decodeBase32(text: string): Uint8Array {
	const clean = text.toUpperCase().replace(/[\s=]/g, "");
	const bytes: number[] = [];
	let buffer = 0;
	let bits = 0;

	for (const character of clean) {
		const value = BASE32.indexOf(character);
		if (value < 0) throw new Error("The authenticator secret isn't valid base32.");

		buffer = (buffer << 5) | value;
		bits += 5;

		if (bits >= 8) {
			bits -= 8;
			bytes.push((buffer >> bits) & 0xff);
		}
	}

	return Uint8Array.from(bytes);
}

/**
 * Encodes bytes as base32, without padding, as authenticator apps expect.
 *
 * @param bytes The bytes.
 * @returns The text.
 */
export function encodeBase32(bytes: Uint8Array): string {
	let text = "";
	let buffer = 0;
	let bits = 0;

	for (const byte of bytes) {
		buffer = (buffer << 8) | byte;
		bits += 8;

		while (bits >= 5) {
			bits -= 5;
			text += BASE32[(buffer >> bits) & 31];
		}
	}

	if (bits > 0) text += BASE32[(buffer << (5 - bits)) & 31];

	return text;
}

/**
 * Makes a new authenticator secret: 20 random bytes, the size RFC 4226 recommends for SHA-1.
 *
 * @returns The secret, in base32.
 */
export function createSecret(): string {
	return encodeBase32(randomBytes(20));
}

/**
 * Works out the code for one time step: authenticator app codes (TOTP, RFC 6238), six digits
 * from HMAC-SHA1 over 30-second steps.
 *
 * @param secret The secret's bytes.
 * @param step The time step, counted from the Unix epoch.
 * @returns The six-digit code.
 */
export function codeAt(secret: Uint8Array, step: number): string {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(step));

	const digest = createHmac("sha1", secret).update(counter).digest();
	const offset = digest[digest.length - 1]! & 0x0f;
	const value = digest.readUInt32BE(offset) & 0x7fffffff;

	return String(value % 1_000_000).padStart(6, "0");
}

/**
 * Checks a code against the time steps around now.
 *
 * @param secret The secret's bytes.
 * @param code The code entered.
 * @param now The current time, in milliseconds.
 * @returns The step the code belongs to, so it can't be used twice, or null when it's wrong.
 */
export function verifyCode(secret: Uint8Array, code: string, now: number): number | null {
	if (!/^\d{6}$/.test(code)) return null;

	const current = Math.floor(now / 1_000 / STEP_SECONDS);
	const entered = Buffer.from(code);

	for (let step = current - DRIFT_STEPS; step <= current + DRIFT_STEPS; step++) {
		// Compared in constant time, so timing doesn't reveal how many digits matched.
		if (timingSafeEqual(Buffer.from(codeAt(secret, step)), entered)) return step;
	}

	return null;
}

/**
 * Builds the link authenticator apps read from a QR code.
 *
 * @param secret The secret, in base32.
 * @param label Who it's for, shown in the app.
 * @returns The otpauth:// link.
 */
export function authenticatorLink(secret: string, label: string): string {
	const name = encodeURIComponent(`Repaint dev panel:${label}`);

	return `otpauth://totp/${name}?secret=${secret}&issuer=${encodeURIComponent("Repaint dev panel")}&algorithm=SHA1&digits=6&period=${STEP_SECONDS}`;
}
