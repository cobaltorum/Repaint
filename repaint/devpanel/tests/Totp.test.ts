import { describe, expect, test } from "bun:test";

import {
	authenticatorLink,
	codeAt,
	createSecret,
	decodeBase32,
	encodeBase32,
	verifyCode
} from "../src/server/Totp";

/** RFC 6238's SHA-1 test secret, "12345678901234567890" as ASCII. */
const RFC_SECRET = new TextEncoder().encode("12345678901234567890");

describe("codeAt", () => {
	// RFC 6238 Appendix B, SHA-1, cut to six digits.
	test.each([
		[59, "287082"],
		[1_111_111_109, "081804"],
		[1_111_111_111, "050471"],
		[1_234_567_890, "005924"],
		[2_000_000_000, "279037"],
		[20_000_000_000, "353130"]
	])("matches the RFC's code at %i seconds", (seconds, code) => {
		expect(codeAt(RFC_SECRET, Math.floor(seconds / 30))).toBe(code);
	});
});

describe("verifyCode", () => {
	const now = 1_234_567_890_000;
	const step = Math.floor(now / 30_000);

	test("accepts the current code and returns its step", () => {
		expect(verifyCode(RFC_SECRET, codeAt(RFC_SECRET, step), now)).toBe(step);
	});

	test("accepts a code one step either side, for clock drift", () => {
		expect(verifyCode(RFC_SECRET, codeAt(RFC_SECRET, step - 1), now)).toBe(step - 1);
		expect(verifyCode(RFC_SECRET, codeAt(RFC_SECRET, step + 1), now)).toBe(step + 1);
	});

	test("refuses a code two steps away", () => {
		const old = codeAt(RFC_SECRET, step - 2);
		const others = [-1, 0, 1].map(offset => codeAt(RFC_SECRET, step + offset));

		// Skip the rare case where the old code collides with a current one.
		if (!others.includes(old)) expect(verifyCode(RFC_SECRET, old, now)).toBeNull();
	});

	test("refuses anything that isn't six digits", () => {
		expect(verifyCode(RFC_SECRET, "", now)).toBeNull();
		expect(verifyCode(RFC_SECRET, "12345", now)).toBeNull();
		expect(verifyCode(RFC_SECRET, "1234567", now)).toBeNull();
		expect(verifyCode(RFC_SECRET, "12345a", now)).toBeNull();
	});
});

describe("base32", () => {
	test("round-trips a new secret of 20 bytes", () => {
		const secret = createSecret();

		expect(secret).toMatch(/^[A-Z2-7]{32}$/);
		expect(decodeBase32(secret)).toHaveLength(20);
		expect(encodeBase32(decodeBase32(secret))).toBe(secret);
	});

	test("ignores spaces, case and padding", () => {
		expect(decodeBase32("mfrg gzdf mztw q2lk====")).toEqual(decodeBase32("MFRGGZDFMZTWQ2LK"));
	});

	test("refuses characters base32 doesn't use", () => {
		expect(() => decodeBase32("ABC1")).toThrow();
	});
});

test("authenticatorLink names the panel and the developer", () => {
	expect(authenticatorLink("ABC", "eddy")).toBe(
		"otpauth://totp/Repaint%20dev%20panel%3Aeddy?secret=ABC&issuer=Repaint%20dev%20panel&algorithm=SHA1&digits=6&period=30"
	);
});
