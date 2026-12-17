import { commandsToSync, isCommandEnabled } from "@repaint/config";
import { describe, expect, test } from "vitest";
import { convertConfig, convertPattern } from "../src/Convert.js";

const ROLE = "200000000000000001";
const CHANNEL = "400000000000000001";
const OTHER_CHANNEL = "400000000000000002";
const MEMBER = "300000000000000002";
const WEBHOOK = "https://discord.com/api/webhooks/700000000000000001/token";

/**
 * A v1 configuration with every feature on.
 */
function v1Config() {
	const log = (channel: string, events: string[]) => ({
		id: "700000000000000001",
		url: WEBHOOK,
		token: "token",
		channel_id: channel,
		events
	});

	return {
		message_reports: {
			enabled: true,
			webhook_url: WEBHOOK,
			webhook_channel: CHANNEL,
			auto_disregard_after: "86400000",
			placeholder_reason: "",
			blacklisted_users: [MEMBER],
			notify_roles: ["here", ROLE]
		},
		ban_requests: {
			webhook_url: WEBHOOK,
			webhook_channel: CHANNEL,
			additional_info: "Appeal."
		},
		highlights: { enabled: true, max_patterns: 30 },
		quick_mutes: {
			purge_limit: 50,
			channel_scoping: [
				{ channel_id: CHANNEL, type: 0 },
				{ channel_id: OTHER_CHANNEL, type: 1 }
			]
		},
		quick_purges: { max_limit: 200 },
		logging_webhooks: [
			log(CHANNEL, ["QuickMuteExecuted", "QuickPurgeExecuted", "MessageReportReviewed"]),
			log(OTHER_CHANNEL, [
				"QuickMuteResult",
				"QuickPurgeResult",
				"MessageReportReviewed",
				"BanRequestResult"
			])
		],
		permission_scopes: [
			{ role_id: ROLE, allowed_permissions: ["ReviewMessageReports", "UseQuickMute"] },
			{ role_id: MEMBER, allowed_permissions: ["UseHighlights"] }
		]
	};
}

describe("converting v1's settings", () => {
	test("every feature keeps working as it did", () => {
		const { config, highlightRoles } = convertConfig(v1Config());

		expect(config.message_reports).toMatchObject({
			enabled: true,
			webhook: { url: WEBHOOK, channel_id: CHANNEL },
			auto_disregard_after: "86400000ms",
			default_reason: null,
			delete_submission_on_review: true,
			reviewer_roles: [ROLE],
			notify_roles: ["here", ROLE],
			blacklisted_users: [{ user_id: MEMBER, until: null }]
		});
		expect(config.ban_requests).toMatchObject({
			enabled: true,
			reviewer_roles: [],
			notify_requester: true
		});
		expect(config.highlights).toMatchObject({ enabled: true, max_patterns: 30 });
		expect(config.quick_actions.mutes).toMatchObject({
			enabled: true,
			purge_limit: 50,
			allowed_roles: [ROLE],
			channel_scopes: [
				{ channel_id: CHANNEL, type: "Include" },
				{ channel_id: OTHER_CHANNEL, type: "Exclude" }
			]
		});
		expect(config.quick_actions.purges).toMatchObject({ enabled: true, maximum: 200 });
		expect(config.logging).toMatchObject({
			quick_mutes: { webhooks: [{ url: WEBHOOK, channel_id: CHANNEL }] },
			quick_purges: { webhooks: [{ channel_id: CHANNEL }] },
			quick_mute_results: { webhooks: [{ channel_id: OTHER_CHANNEL }] },
			quick_purge_results: { webhooks: [{ channel_id: OTHER_CHANNEL }] },
			reports: { webhooks: [{ channel_id: CHANNEL }, { channel_id: OTHER_CHANNEL }] },
			ban_requests: { webhooks: [] },
			ban_request_results: { webhooks: [{ channel_id: OTHER_CHANNEL }] }
		});
		expect(highlightRoles).toEqual([MEMBER]);
	});

	test("what v1 didn't run stays off", () => {
		const stored = v1Config();
		stored.logging_webhooks.pop();
		stored.permission_scopes.pop();

		const { config } = convertConfig({
			...stored,
			message_reports: { ...stored.message_reports, webhook_url: null }
		});

		expect(config.message_reports.enabled).toBe(false);
		expect(config.quick_actions.mutes.enabled).toBe(false);
		expect(config.quick_actions.purges.enabled).toBe(false);
		expect(config.highlights.enabled).toBe(false);
	});

	test("only the commands v1 had, and help, are on", () => {
		const { config } = convertConfig(v1Config());
		const isOn = (name: string) => isCommandEnabled(name, config);

		expect(["quick", "reports", "Report Message", "request", "help"].every(isOn)).toBe(true);
		expect(["purge", "ban", "lockdown", "note"].some(isOn)).toBe(false);
	});

	test.each([undefined, { highlights: "broken" }])("%s gets v1's defaults", stored => {
		const { config } = convertConfig(stored);

		expect(config.message_reports.enabled).toBe(false);
		expect(config.ban_requests.enabled).toBe(false);
	});
});

describe("converting highlight patterns", () => {
	const matches = (pattern: string, text: string) =>
		new RegExp(convertPattern(pattern)!, "i").test(text);

	test("match what they did", () => {
		expect(matches("cat", "A Cat sat")).toBe(true);
		expect(matches("cat", "concatenate")).toBe(false);
		expect(matches("ca*t", "carrot")).toBe(true);
		expect(matches("a* b", "a\nb b")).toBe(true);
	});

	test("ones Repaint can't read are dropped", () => {
		expect(convertPattern("(")).toBeNull();
	});
});

describe("deciding what to sync", () => {
	const permissions = [{ id: ROLE, type: 1, permission: true }];
	const namesOf = (names: (string | null)[], stored: unknown) =>
		commandsToSync(
			names.map(name => ({ name, permissions })),
			convertConfig(stored).config
		).map(command => command.name);

	test("only overrides on commands Repaint registers count", () => {
		expect(namesOf(["config", null, "quick", "Report Message"], v1Config())).toEqual([
			"quick",
			"Report Message"
		]);
		// Every feature is off without its webhook, and so are their commands.
		expect(namesOf(["quick", "reports", "request"], undefined)).toEqual([]);
	});
});
