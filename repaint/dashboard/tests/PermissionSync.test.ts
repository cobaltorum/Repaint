import { expect, test } from "vitest";
import { syncedServer } from "@/lib/PermissionSync";

test("only a permission sync's state names a server", () => {
	expect(syncedServer("aB3_-x.100000000000000001")).toBe("100000000000000001");
	expect(syncedServer("aB3_-x")).toBeNull();
	expect(syncedServer("aB3_-x.100000000000000001/../2")).toBeNull();
	expect(syncedServer(undefined)).toBeNull();
});
