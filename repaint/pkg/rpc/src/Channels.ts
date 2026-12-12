/**
 * The names of everything the RPC system uses in the broker.
 *
 * - `rpc:<ns>:<service>:p:<n>` carries routed calls for partition n. Only its owner listens.
 * - `rpc:<ns>:<service>:all` carries broadcasts. Every instance listens.
 * - `rpc:<ns>:i:<id>` is one instance's or client's inbox. Unrouted calls and replies go here.
 * - `rpc:<ns>:<service>:instances` is the registry hash of live instances.
 * - `rpc:<ns>:once:<request id>` marks a run-once call as taken.
 */

/**
 * The channels and keys of one service.
 *
 * @param namespace Isolates applications sharing one broker.
 * @param service The service's name.
 */
export function serviceKeys(namespace: string, service: string) {
	const prefix = `rpc:${namespace}:${service}`;

	return {
		/**
		 * The channel for routed calls to one partition.
		 */
		partition: (partition: number) => `${prefix}:p:${partition}`,
		/**
		 * The channel every instance of the service hears.
		 */
		broadcast: `${prefix}:all`,
		/**
		 * The hash of live instances.
		 */
		registry: `${prefix}:instances`
	};
}

/**
 * The channel only one instance or client hears.
 *
 * @param namespace Isolates applications sharing one broker.
 * @param id The instance's or client's ID.
 */
export function inboxChannel(namespace: string, id: string): string {
	return `rpc:${namespace}:i:${id}`;
}

/**
 * The key that marks a run-once call as taken.
 *
 * @param namespace Isolates applications sharing one broker.
 * @param requestId The call's ID.
 */
export function onceKey(namespace: string, requestId: string): string {
	return `rpc:${namespace}:once:${requestId}`;
}
