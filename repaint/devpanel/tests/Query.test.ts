import { describe, expect, it } from "vitest";

import {
	BuilderQuerySchema,
	checkEdit,
	checkQuery,
	compileEdit,
	compileQuery,
	type BuilderQuery
} from "@/lib/Query";
import { checkConfig, configPaths } from "@/server/Configs";

const paths = configPaths();

const base: BuilderQuery = {
	table: "MessageReport",
	where: [],
	columns: [],
	order: [],
	limit: 100
};

describe("checkQuery", () => {
	it("accepts a typed query and compiles it with parameters", () => {
		const query: BuilderQuery = {
			...base,
			where: [
				{ column: "status", op: "in", value: ["Pending"] },
				{ column: "reported_at", op: "olderThan", value: { amount: 1, unit: "days" } }
			],
			columns: [{ column: "status" }],
			order: [{ column: "reported_at", direction: "desc" }]
		};

		expect(checkQuery(query, paths)).toEqual([]);

		const compiled = compileQuery(query, paths);

		// The key comes first, so rows can be edited.
		expect(compiled.sql).toMatch(/^select "guild_id" as "guild_id", "id" as "id", "status"/);
		expect(compiled.sql).toContain(`"status"::text IN ($1)`);
		expect(compiled.sql).toContain(`interval '1 day'`);
		expect(compiled.parameters).toEqual(["Pending", 1, 100]);
	});

	it("keeps empty values in when excluding choices", () => {
		const compiled = compileQuery(
			{
				...base,
				where: [{ column: "status", op: "notIn", value: ["Pending", "Resolved"] }]
			},
			paths
		);

		expect(compiled.sql).toContain(
			`("status"::text IS NULL OR "status"::text NOT IN ($1, $2))`
		);
	});

	it("refuses tables, columns, operators and values the catalog doesn't allow", () => {
		expect(checkQuery({ ...base, table: "pg_authid" }, paths)).toHaveLength(1);
		expect(
			checkQuery({ ...base, where: [{ column: `id" OR 1=1 --`, op: "isNull" }] }, paths)
		).toHaveLength(1);
		expect(
			checkQuery(
				{ ...base, where: [{ column: "status", op: "contains", value: "x" }] },
				paths
			)
		).toHaveLength(1);
		expect(
			checkQuery(
				{ ...base, where: [{ column: "status", op: "in", value: ["Nope"] }] },
				paths
			)
		).toHaveLength(1);
		expect(
			checkQuery({ ...base, where: [{ column: "id", op: "eq", value: "1" }] }, paths)
		).toHaveLength(1);
		expect(
			checkQuery({ ...base, order: [{ column: "nope", direction: "asc" }] }, paths)
		).toHaveLength(1);
	});

	it("keeps JSON path keys to plain names", () => {
		const parsed = BuilderQuerySchema.safeParse({
			...base,
			table: "Config",
			columns: [{ column: "data", path: ["a}'; DROP TABLE x; --"] }]
		});

		expect(parsed.success).toBe(false);
	});

	it("reads config paths from the config's schema", () => {
		const config = paths["Config.data"] ?? [];

		expect(config.length).toBeGreaterThan(50);
		expect(config.some(entry => entry.path[0] === "automod")).toBe(true);
	});
});

describe("checkEdit", () => {
	it("compiles one row's change, matched on its whole key", () => {
		const edit = {
			table: "MessageReport",
			key: { guild_id: "123456789012345678", id: 4 },
			set: { status: "Resolved" }
		};

		expect(checkEdit(edit)).toEqual([]);

		const compiled = compileEdit(edit);

		expect(compiled.sql).toBe(
			`update "MessageReport" set "status" = $1::"MessageReportStatus" where "guild_id" = $2::text and "id" = $3::int4`
		);
		expect(compiled.parameters).toEqual(["Resolved", "123456789012345678", 4]);
	});

	it("refuses partial keys, key changes, bad values and invalid configs", () => {
		const key = { guild_id: "123456789012345678", id: 4 };

		expect(
			checkEdit({ table: "MessageReport", key: { id: 4 }, set: { status: "Resolved" } })
		).not.toEqual([]);
		expect(checkEdit({ table: "MessageReport", key, set: { id: 5 } })).not.toEqual([]);
		expect(checkEdit({ table: "MessageReport", key, set: { status: "Nope" } })).not.toEqual(
			[]
		);
		expect(checkEdit({ table: "MessageReport", key, set: { status: null } })).not.toEqual([]);
		expect(
			checkEdit(
				{
					table: "Config",
					key: { id: "123456789012345678" },
					set: { data: { automod: 5 } }
				},
				checkConfig
			)
		).not.toEqual([]);
	});
});
