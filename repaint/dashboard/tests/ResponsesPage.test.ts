import { expect, test } from "bun:test";

import { groupName, shortLabel } from "@/pages/ResponsesPage";

test("a response's name drops its group's words and reads as a sentence", () => {
	expect(shortLabel("Purge Invalid Count", "purge")).toBe("Invalid count");
	expect(shortLabel("Ban Request Approved DM", "ban_request")).toBe("Approved DM");
	expect(shortLabel("Log Message Delete", "logging")).toBe("Log message delete");
	// A name that is only the group's words keeps them.
	expect(shortLabel("Ping", "ping")).toBe("Ping");
});

test("groups get readable names", () => {
	expect(groupName("ban_request")).toBe("Ban request");
	expect(groupName("quick")).toBe("Quick actions");
});
