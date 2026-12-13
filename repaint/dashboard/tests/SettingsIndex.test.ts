import { expect, test } from "bun:test";
import { buildSettingsIndex } from "../scripts/SettingsIndex";
import { findPage, isSubpage } from "@/lib/Pages";
import { SETTINGS_INDEX } from "@/lib/SettingsIndex";

test("the settings index is up to date (run `bun run settings-index` if not)", () => {
	expect(SETTINGS_INDEX).toEqual(buildSettingsIndex());
});

test("every indexed setting is on a real page", () => {
	for (const setting of SETTINGS_INDEX) {
		expect(findPage(setting.page)).toBeDefined();

		if (setting.path) expect(isSubpage(setting.page, setting.path.split("/"))).toBe(true);
	}
});
