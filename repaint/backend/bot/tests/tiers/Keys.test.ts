import { expect, test } from "vitest";

import { normalizeTierKey } from "@repaint/database/keys";

test("normalizeTierKey reads a key as it's handed out, with its prefix", () => {
	expect(normalizeTierKey("REPAINT-ABCDE-FGHJK-MNPQR-STVWX")).toBe("ABCDEFGHJKMNPQRSTVWX");
	expect(normalizeTierKey(" repaint abcde fghjk mnpqr stvwx ")).toBe("ABCDEFGHJKMNPQRSTVWX");
});

test("normalizeTierKey still reads look-alike letters and keys without the prefix", () => {
	expect(normalizeTierKey("REPAINT-OBCDE-FGHJK-MNPQR-STVWI")).toBe("0BCDEFGHJKMNPQRSTVW1");
	expect(normalizeTierKey("ABCDE-FGHJK-MNPQR-STVWX")).toBe("ABCDEFGHJKMNPQRSTVWX");
	expect(normalizeTierKey("REPAINT-ABCDE")).toBeNull();
});
