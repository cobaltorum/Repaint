import { describe, expect, test } from "bun:test";

import { savedMediaNote } from "../src/server/Transcripts";

describe("notes on saved media", () => {
	test("a whole file has no note", () => {
		expect(
			savedMediaNote({ original_size: null, kept_seconds: null, duration_seconds: null })
		).toBeNull();
	});

	test("a trimmed video says how much was kept", () => {
		expect(
			savedMediaNote({
				original_size: "300000000",
				kept_seconds: 65.4,
				duration_seconds: 600
			})
		).toBe("Shows the first 1:05 of 10:00.");
	});

	test("a trimmed file without a known length gives its original size", () => {
		expect(
			savedMediaNote({
				original_size: "312000000",
				kept_seconds: 9,
				duration_seconds: null
			})
		).toBe("Shows the first 0:09 of a 312 MB file.");
	});

	test("a compressed picture gives its original size", () => {
		expect(
			savedMediaNote({
				original_size: "8400000",
				kept_seconds: null,
				duration_seconds: null
			})
		).toBe("Compressed from 8.4 MB.");
	});
});
