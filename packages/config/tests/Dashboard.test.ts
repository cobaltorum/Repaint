import { describe, expect, test } from "vitest";
import {
	DashboardConfigSchema,
	assertDashboardGrants,
	canManageEvidence,
	resolveDashboardAccess
} from "../src/Dashboard.js";

const OWNER_ID = "300000000000000001";
const USER_ID = "300000000000000002";
const ROLE_ID = "300000000000000003";
const ADMINISTRATOR = 8n;
const MANAGE_GUILD = 32n;
const BAN_MEMBERS = 4n;

/**
 * Works out a member's dashboard access.
 *
 * @param data Their permissions and roles, and the server's grants.
 * @returns Their access.
 */
function access(
	data: {
		userId?: string;
		permissions?: bigint;
		roles?: string[];
		grants?: Record<string, unknown>;
	} = {}
) {
	return resolveDashboardAccess({
		ownerId: OWNER_ID,
		userId: data.userId ?? USER_ID,
		roles: data.roles ?? [],
		permissions: data.permissions ?? 0n,
		config: DashboardConfigSchema.parse(data.grants ?? {})
	});
}

describe("dashboard access", () => {
	test("the owner and administrators get everything", () => {
		const everything = { allowed: true, canModerate: true, canManageAccess: true };

		expect(access({ userId: OWNER_ID })).toEqual(everything);
		expect(access({ permissions: ADMINISTRATOR })).toEqual(everything);
	});

	test("Manage Server opens the settings, but not who else may", () => {
		expect(access({ permissions: MANAGE_GUILD })).toEqual({
			allowed: true,
			canModerate: true,
			canManageAccess: false
		});
	});

	test("granted users and roles open the settings", () => {
		expect(access({ grants: { users: [USER_ID] } }).allowed).toBe(true);
		expect(access({ roles: [ROLE_ID], grants: { roles: [ROLE_ID] } }).allowed).toBe(true);
	});

	test("moderation grants open moderation only", () => {
		expect(access({ grants: { moderation_users: [USER_ID] } })).toEqual({
			allowed: false,
			canModerate: true,
			canManageAccess: false
		});
		expect(
			access({ roles: [ROLE_ID], grants: { moderation_roles: [ROLE_ID] } }).allowed
		).toBe(false);
	});

	test("moderator permissions alone open nothing", () => {
		expect(access({ permissions: BAN_MEMBERS })).toEqual({
			allowed: false,
			canModerate: false,
			canManageAccess: false
		});
	});
});

describe("changing who has access", () => {
	const current = DashboardConfigSchema.parse({ users: [USER_ID] });

	test.each([
		["users", { users: [USER_ID, OWNER_ID] }],
		["roles", { roles: [ROLE_ID] }],
		["moderation users", { moderation_users: [USER_ID] }],
		["moderation roles", { moderation_roles: [ROLE_ID] }],
		["editor permissions", { require_editor_permissions: false }]
	])("only the owner and administrators can change %s", (_, change) => {
		const next = { ...current, ...change };

		expect(() => assertDashboardGrants({ canManageAccess: false, current, next })).toThrow();
		expect(() =>
			assertDashboardGrants({ canManageAccess: true, current, next })
		).not.toThrow();
	});

	test("saving other settings with the grants unchanged is fine", () => {
		expect(() =>
			assertDashboardGrants({ canManageAccess: false, current, next: { ...current } })
		).not.toThrow();
	});
});

describe("managing evidence", () => {
	const manage = (data: { userId?: string; permissions?: bigint; roles?: string[] }) =>
		canManageEvidence({
			ownerId: OWNER_ID,
			userId: data.userId ?? USER_ID,
			roles: data.roles ?? [],
			permissions: data.permissions ?? 0n,
			managerRoles: [ROLE_ID]
		});

	test("the owner, administrators, Manage Server and manager roles", () => {
		expect(manage({ userId: OWNER_ID })).toBe(true);
		expect(manage({ permissions: ADMINISTRATOR })).toBe(true);
		expect(manage({ permissions: MANAGE_GUILD })).toBe(true);
		expect(manage({ roles: [ROLE_ID] })).toBe(true);
	});

	test("not anyone else", () => {
		expect(manage({ permissions: BAN_MEMBERS })).toBe(false);
	});
});
