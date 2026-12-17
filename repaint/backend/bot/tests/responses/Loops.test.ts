import { describe, expect, test } from "vitest";
import {
	compileResponse,
	createResponseVariableExample,
	getResponseVariables,
	renderCompiledResponse,
	type ResponseTemplateObject
} from "@repaint/responses";

const VARIABLES = {
	title: { type: "string", description: "A heading.", example: "Roles" },
	roles: {
		type: "collection",
		description: "Roles and their members.",
		example: [],
		items: {
			name: { type: "string", description: "The role's name.", example: "Mods" },
			members: {
				type: "collection",
				description: "The role's members.",
				example: [],
				items: { id: { type: "string", description: "A member's ID.", example: "1" } }
			}
		}
	}
} as const;

const ROLES = [
	{ name: "Mods", members: [{ id: "1" }, { id: "2" }] },
	{ name: "Admins", members: [] },
	{ name: "Owners", members: [{ id: "3" }] }
];

/**
 * Renders a template with the roles above.
 *
 * @param template The template.
 * @param roles The roles to render.
 * @returns The render result.
 */
function render(template: ResponseTemplateObject, roles: unknown = ROLES) {
	return renderCompiledResponse(compileResponse("normal", VARIABLES, template), "1", "test", {
		title: "Roles",
		roles
	});
}

describe("lists inside list items", () => {
	test("repeat for each item, with the outer item and the root in reach", () => {
		const nested = render({
			embeds: [
				{
					$each: "roles",
					$as: "role",
					$template: {
						title: "${role.name}",
						description: {
							$each: "role.members",
							$as: "member",
							$template: "${title}/${role.name}/<@${member.id}>",
							$separator: ", "
						}
					}
				}
			]
		});

		expect(nested).toMatchObject({
			status: "ready",
			body: {
				embeds: [
					{ title: "Mods", description: "Roles/Mods/<@1>, Roles/Mods/<@2>" },
					{ title: "Admins" },
					{ title: "Owners", description: "Roles/Owners/<@3>" }
				]
			}
		});
	});

	test("an inner repeat can reuse the outer item's name", () => {
		const result = render({
			content: {
				$each: "roles",
				$as: "item",
				$template: {
					$each: "item.members",
					$as: "item",
					$template: "${item.id}",
					$separator: " "
				},
				$separator: " "
			}
		});

		expect(result).toMatchObject({ status: "ready", body: { content: "1 2  3" } });
	});

	test("an item's list can only be used by a repeat", () => {
		expect(() => compileResponse("normal", VARIABLES, { content: "${roles}" })).toThrow();
		expect(() =>
			compileResponse("normal", VARIABLES, {
				content: {
					$each: "roles",
					$as: "role",
					$template: "${role.members}"
				}
			})
		).toThrow(/can only be used by \$each/);
	});

	test("inside a repeat, a whole list can't be repeated again", () => {
		// Each level would multiply the work by the list's length.
		expect(() =>
			compileResponse("normal", VARIABLES, {
				content: {
					$each: "roles",
					$as: "role",
					$template: { $each: "roles", $as: "other", $template: "${other.name}" }
				}
			})
		).toThrow(/only a list belonging to the item/);
	});

	test("a list inside an item is checked like any other", () => {
		expect(() =>
			render({ content: { $each: "roles", $as: "role", $template: "${role.name}" } }, [
				{ name: "Mods", members: [{ id: 1 }] }
			])
		).toThrow(/roles\[0\]\.members\[0\]\.id/);
	});

	test("the docs' example lists every log link of each infraction", () => {
		const key = "list_infractions.result";
		const variables = getResponseVariables(key);
		const result = renderCompiledResponse(
			compileResponse("normal", variables, {
				content: {
					$each: "infraction_list_entries",
					$as: "entry",
					$template: {
						$each: "entry.log_urls",
						$as: "log",
						$template: "#${entry.id}: ${log.url}",
						$separator: "\n"
					},
					$separator: "\n"
				}
			}),
			"1",
			key,
			createResponseVariableExample(variables)
		);

		expect(result).toMatchObject({
			status: "ready",
			body: {
				content: "#42: https://discord.com/channels/100000000000000000/100000000000000001/100000000000000002"
			}
		});
	});
});
