import { MessageFlags } from "@discordjs/core";

import type { ResponseBody } from "./Types.js";

/**
 * Checks whether a rendered message uses the newer layout, Components V2, where its components
 * are its content.
 *
 * @param body The rendered message.
 * @returns Whether the message has the Components V2 flag.
 */
export function usesComponentsV2(body: ResponseBody): boolean {
	return (Number(body.flags ?? 0) & MessageFlags.IsComponentsV2) !== 0;
}

/**
 * Puts the bot's own control rows, such as page buttons, on a rendered message. A classic message
 * swaps its action rows for the controls; a message using the newer layout keeps everything it
 * has and gets the controls underneath, since its components are its content.
 *
 * @param body The rendered message.
 * @param rows The control rows to add, or none to show no controls.
 * @returns The message with its controls.
 */
export function withControlRows(
	body: ResponseBody,
	rows: NonNullable<ResponseBody["components"]>
): ResponseBody {
	const components = usesComponentsV2(body) ? [...(body.components ?? []), ...rows] : rows;
	return { ...body, components };
}
