/**
 * Error codes the library itself raises. Handlers may use any other string as well.
 */
export const RPC_ERROR_CODES = {
	/**
	 * No live instance owns the target partition or serves the contract's service.
	 */
	Unavailable: "UNAVAILABLE",
	/**
	 * No reply arrived before the call's deadline.
	 */
	Timeout: "TIMEOUT",
	/**
	 * The instance that received the call was at its concurrency limit.
	 */
	Busy: "BUSY",
	/**
	 * The request failed the contract's schema.
	 */
	BadRequest: "BAD_REQUEST",
	/**
	 * The request or response exceeded a size limit.
	 */
	TooLarge: "TOO_LARGE",
	/**
	 * The handler failed unexpectedly. Its details stay on the service.
	 */
	Internal: "INTERNAL"
} as const;

/**
 * A code raised by the library.
 */
export type RpcErrorCode = (typeof RPC_ERROR_CODES)[keyof typeof RPC_ERROR_CODES];

/**
 * A failure that crosses the wire. Handlers throw it to send a code and message to the caller
 * unchanged; any other thrown value reaches the caller as {@link RPC_ERROR_CODES.Internal}.
 */
export class RpcError extends Error {
	/**
	 * A stable, machine-readable reason, such as `TIMEOUT` or a handler's own `FORBIDDEN`.
	 */
	public readonly code: RpcErrorCode | (string & {});

	/**
	 * @param code A stable, machine-readable reason.
	 * @param message A safe explanation the caller may show to people.
	 */
	public constructor(code: RpcErrorCode | (string & {}), message: string) {
		super(message);
		this.name = "RpcError";
		this.code = code;
	}
}
