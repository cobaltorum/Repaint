import { expect, test } from "bun:test";

import { TierManager } from "@lib/Tiers.js";

test("normalizeKey reads a key as it's handed out, with its prefix", () => {
	expect(TierManager.normalizeKey("REPAINT-ABCDE-FGHJK-MNPQR-STVWX")).toBe(
		"ABCDEFGHJKMNPQRSTVWX"
	);
	expect(TierManager.normalizeKey(" repaint abcde fghjk mnpqr stvwx ")).toBe(
		"ABCDEFGHJKMNPQRSTVWX"
	);
});

test("normalizeKey still reads look-alike letters and keys without the prefix", () => {
	expect(TierManager.normalizeKey("REPAINT-OBCDE-FGHJK-MNPQR-STVWI")).toBe(
		"0BCDEFGHJKMNPQRSTVW1"
	);
	expect(TierManager.normalizeKey("ABCDE-FGHJK-MNPQR-STVWX")).toBe("ABCDEFGHJKMNPQRSTVWX");
	expect(TierManager.normalizeKey("REPAINT-ABCDE")).toBeNull();
});
