import type { ResponseTemplate } from "./Types.js";

import { z } from "zod";

/**
 * The schema for a JSON-compatible Discord response template.
 */
export const ResponseTemplateSchema = z
	.record(z.string(), z.json())
	.transform(template => template as ResponseTemplate);
