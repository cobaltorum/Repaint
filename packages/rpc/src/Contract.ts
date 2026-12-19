import type { z } from "zod";

import type { Router } from "./Routing.js";

/**
 * A topic is `<service>.<name>`; the first segment names the service that answers it.
 */
const TOPIC_PATTERN = /^[a-z][\w-]*\.[\w.-]+$/i;

/**
 * What a contract declares.
 */
export interface ContractDefinition<Request extends z.ZodType, Response extends z.ZodType> {
	/**
	 * `<service>.<name>`, unique within the service.
	 */
	topic: string;

	/**
	 * Validates the request on both the caller and the service.
	 */
	request: Request;

	/**
	 * Validates the response on the service before it's sent. `z.custom<T>()` skips the check.
	 */
	response: Response;

	/**
	 * Sends each call to the instance that owns its partition. Without it, any one live instance
	 * answers.
	 */
	route?: Router<z.output<Request>>;

	/**
	 * Runs the handler at most once per call, even if two instances receive it. Use for mutations.
	 */
	once?: boolean;

	/**
	 * The default deadline in milliseconds. Calls may override it.
	 */
	timeout?: number;
}

/**
 * A shared description of one call: its topic, schemas and delivery rules.
 */
export interface Contract<
	// `any` lets every contract satisfy a bare `Contract`; `route` takes its request as a parameter,
	// so a routed contract can't widen to `Router<unknown>`.
	// oxlint-disable-next-line no-explicit-any
	Request extends z.ZodType = z.ZodType<any>,
	// oxlint-disable-next-line no-explicit-any
	Response extends z.ZodType = z.ZodType<any>
> extends Readonly<ContractDefinition<Request, Response>> {
	/**
	 * The service that answers this contract, taken from the topic's first segment.
	 */
	readonly service: string;
}

/**
 * The input a caller passes for a contract.
 */
export type RequestInput<C extends Contract> = z.input<C["request"]>;

/**
 * The parsed request a handler receives.
 */
export type RequestOutput<C extends Contract> = z.output<C["request"]>;

/**
 * The value a handler returns.
 */
export type ResponseInput<C extends Contract> = z.input<C["response"]>;

/**
 * The value a caller receives.
 */
export type ResponseOutput<C extends Contract> = z.output<C["response"]>;

/**
 * Declares a call shared between the callers and the service that answers it.
 *
 * @param definition The topic, schemas and delivery rules.
 * @returns The frozen contract.
 * @throws If the topic isn't `<service>.<name>` or the timeout isn't a positive integer.
 */
export function defineContract<Request extends z.ZodType, Response extends z.ZodType>(
	definition: ContractDefinition<Request, Response>
): Contract<Request, Response> {
	if (!TOPIC_PATTERN.test(definition.topic))
		throw new TypeError(`The topic "${definition.topic}" must look like "<service>.<name>".`);
	if (
		definition.timeout !== undefined &&
		(!Number.isInteger(definition.timeout) || definition.timeout < 1)
	)
		throw new TypeError(`The timeout of "${definition.topic}" must be a positive integer.`);

	return Object.freeze({ ...definition, service: definition.topic.split(".", 1)[0]! });
}
