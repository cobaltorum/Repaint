import { describe, expect, test } from "bun:test";
import {
	RESPONSE_DEFINITIONS,
	createResponseVariableExample,
	getCompiledResponseDefault,
	getResponseFormat,
	getResponseVariables,
	renderCompiledResponse,
	type ResponseKey
} from "@repaint/responses";

const KEYS = (Object.keys(RESPONSE_DEFINITIONS) as ResponseKey[]).filter(
	key => getResponseFormat(key) !== "text"
);

describe("default responses", () => {
	test.each(KEYS)("%s renders with its example variables", key => {
		const variables = createResponseVariableExample(getResponseVariables(key));
		const result = renderCompiledResponse(
			getCompiledResponseDefault(key),
			"1",
			key,
			variables
		);

		if (result.status === "invalid") throw new Error(JSON.stringify(result));
		expect(["ready", "disabled", "empty"]).toContain(result.status);
	});

	test.each(KEYS)("%s uses components, not embeds", key => {
		expect(JSON.stringify(RESPONSE_DEFINITIONS[key].default)).not.toContain('"embeds"');
	});
});
