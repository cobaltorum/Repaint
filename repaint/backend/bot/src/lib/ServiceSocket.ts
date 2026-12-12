import { createConnection, Socket } from "node:net";
import { decode, encode } from "@msgpack/msgpack";

/**
 * The opcode of an error reply.
 */
const ERROR_RESPONSE = 255;

/**
 * Replies use the request's opcode plus this.
 */
const RESPONSE_OFFSET = 128;

/**
 * The opcode every service answers with its protocol version.
 */
const PING = 1;

/**
 * The largest frame either side sends.
 */
const MAXIMUM_FRAME_SIZE = 32 * 1024 * 1024;

/**
 * How long the client waits before reconnecting after the connection fails, in milliseconds.
 */
const RECONNECT_DELAY_MS = 1_000;

/**
 * The most requests that may wait for a reply at once.
 */
const MAXIMUM_PENDING_REQUESTS = 4_096;

/**
 * A failure a service reported.
 */
export class ServiceError extends Error {
	/**
	 * The service's error code: 1 for an invalid request, 3 when overloaded, 4 for internal errors.
	 */
	public readonly code: number;

	/**
	 * @param code The service's error code.
	 * @param message The service's description.
	 */
	public constructor(code: number, message: string) {
		super(message);
		this.name = "ServiceError";
		this.code = code;
	}
}

/**
 * A request the service didn't answer in time.
 */
export class ServiceTimeoutError extends Error {
	/**
	 * @param service The service's name, such as "media".
	 */
	public constructor(service: string) {
		super(`The ${service} service did not respond in time.`);
		this.name = "ServiceTimeoutError";
	}
}

/**
 * The longest token the services accept in a TCP handshake.
 */
const MAXIMUM_TOKEN_SIZE = 1_024;

/**
 * Where a service listens: a Unix socket or Windows named pipe, or a TCP address that needs the
 * shared token, for hosts where the bot can't share a socket file with it.
 */
export type ServiceAddress =
	| { readonly path: string }
	| { readonly host: string; readonly port: number; readonly token: string };

/**
 * How to reach a service.
 */
export interface ServiceSocketOptions {
	/** The service's name, for errors. */
	readonly name: string;

	/** Where the service listens. */
	readonly address: ServiceAddress;

	/** The protocol version the bot speaks. */
	readonly protocolVersion: number;

	/** How long a request may wait for its reply by default, in milliseconds. */
	readonly timeoutMs: number;
}

/**
 * A request waiting for its reply.
 */
interface PendingRequest {
	/**
	 * The reply opcode that settles the request.
	 */
	readonly response: number;

	/**
	 * Fails the request when it takes too long.
	 */
	readonly timeout: NodeJS.Timeout;

	/**
	 * Settles the request with the reply's payload.
	 */
	readonly resolve: (value: unknown) => void;

	/**
	 * Settles the request with an error.
	 */
	readonly reject: (error: Error) => void;
}

/**
 * A connection to one of Repaint's local services: the message store or media.
 *
 * Frames are a 4-byte big-endian length, then a 1-byte opcode, a 4-byte request ID, and a
 * MessagePack payload. Replies use the request's opcode plus 128; errors use 255 with
 * `[code, message]`. Requests are written in the order they're made.
 */
export class ServiceSocket {
	/**
	 * How to reach the service.
	 */
	private readonly _options: ServiceSocketOptions;

	/**
	 * The open connection, or null before connecting and after it closes.
	 */
	private _socket: Socket | null = null;

	/**
	 * The connection being opened, shared by the requests waiting on it.
	 */
	private _connecting: Promise<Socket> | null = null;

	/**
	 * When the client may try to connect again after a failure.
	 */
	private _retryAfter = 0;

	/**
	 * The error reported to requests made before the client may reconnect.
	 */
	private _connectionError: Error;

	/**
	 * Bytes received that don't form a whole frame yet.
	 */
	private _buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

	/**
	 * The ID the last request used.
	 */
	private _lastRequestId = 0;

	/**
	 * The requests waiting for a reply, by request ID.
	 */
	private readonly _pending = new Map<number, PendingRequest>();

	/**
	 * @param options How to reach the service.
	 */
	public constructor(options: ServiceSocketOptions) {
		this._options = options;
		this._connectionError = new Error(`The ${options.name} service is unavailable.`);
	}

	/**
	 * Connects and checks the service speaks this client's protocol.
	 *
	 * @throws Error If the service is unavailable or speaks another protocol version.
	 */
	public async connect(): Promise<void> {
		const [version] = (await this.request(PING, [])) as [number];

		if (version !== this._options.protocolVersion) {
			throw new Error(
				`The ${this._options.name} service speaks protocol version ${version}, but the bot needs ${this._options.protocolVersion}.`
			);
		}
	}

	/**
	 * Closes the connection and fails the requests waiting on it.
	 */
	public close(): void {
		const socket = this._socket;

		this._socket = null;
		this._buffer = Buffer.alloc(0);
		socket?.destroy();
		this._rejectPending(new Error(`The ${this._options.name} connection was closed.`));
	}

	/**
	 * Sends a request and waits for its reply.
	 *
	 * @param operation The request's opcode.
	 * @param payload The request, encoded as MessagePack.
	 * @param timeoutMs How long to wait for the reply.
	 * @returns The reply's payload.
	 * @throws ServiceError If the service reports a failure.
	 * @throws ServiceTimeoutError If the service doesn't answer in time.
	 */
	public async request(
		operation: number,
		payload: unknown,
		timeoutMs: number = this._options.timeoutMs
	): Promise<unknown> {
		if (this._pending.size >= MAXIMUM_PENDING_REQUESTS) {
			throw new Error(`The ${this._options.name} client request queue is full.`);
		}

		const encoded = encode(payload);
		const size = encoded.length + 5;

		if (size > MAXIMUM_FRAME_SIZE) {
			throw new RangeError(
				`The ${this._options.name} request exceeds the maximum frame size.`
			);
		}

		const socket = await this._getSocket();
		const requestId = this._createRequestId();
		const frame = Buffer.allocUnsafe(size + 4);

		frame.writeUInt32BE(size, 0);
		frame[4] = operation;
		frame.writeUInt32BE(requestId, 5);
		frame.set(encoded, 9);

		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				this._pending.delete(requestId);
				reject(new ServiceTimeoutError(this._options.name));
			}, timeoutMs);

			timeout.unref();
			this._pending.set(requestId, {
				response: operation + RESPONSE_OFFSET,
				timeout,
				resolve,
				reject
			});

			socket.write(frame, error => {
				if (!error) return;

				clearTimeout(timeout);
				this._pending.delete(requestId);
				reject(error);
			});
		});
	}

	/**
	 * Gets the open connection, opening one when there is none.
	 *
	 * @returns The connection.
	 * @throws Error If the service is unavailable.
	 */
	private async _getSocket(): Promise<Socket> {
		if (this._socket && !this._socket.destroyed) return this._socket;
		if (this._connecting) return this._connecting;
		if (Date.now() < this._retryAfter) throw this._connectionError;

		this._connecting = new Promise<Socket>((resolve, reject) => {
			const socket = openServiceConnection(this._options.address);

			const fail = (error: Error): void => {
				this._connectionError = error;
				this._retryAfter = Date.now() + RECONNECT_DELAY_MS;
				socket.destroy();
				reject(error);
			};

			socket.once("error", fail);
			socket.once("connect", () => {
				socket.off("error", fail);
				this._socket = socket;
				this._buffer = Buffer.alloc(0);
				this._retryAfter = 0;
				socket.on("data", chunk =>
					this._receive(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
				);
				socket.on("error", () => socket.destroy());
				socket.on("close", () => this._disconnect(socket));
				resolve(socket);
			});
		}).finally(() => {
			this._connecting = null;
		});

		return this._connecting;
	}

	/**
	 * Reads whole frames from the received bytes and settles their requests.
	 *
	 * @param chunk The bytes just received.
	 */
	private _receive(chunk: Buffer<ArrayBufferLike>): void {
		this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);
		let offset = 0;

		while (this._buffer.length - offset >= 4) {
			const size = this._buffer.readUInt32BE(offset);

			if (size < 5 || size > MAXIMUM_FRAME_SIZE) {
				this._socket?.destroy(
					new Error(`The ${this._options.name} service sent an invalid frame.`)
				);
				return;
			}

			if (this._buffer.length - offset - 4 < size) break;

			const start = offset + 4;
			const opcode = this._buffer[start]!;
			const requestId = this._buffer.readUInt32BE(start + 1);
			const pending = this._pending.get(requestId);

			offset = start + size;
			if (!pending) continue;

			clearTimeout(pending.timeout);
			this._pending.delete(requestId);

			let payload: unknown;

			try {
				payload = decode(this._buffer.subarray(start + 5, offset));
			} catch (error) {
				pending.reject(error instanceof Error ? error : new Error(String(error)));
				continue;
			}

			if (opcode === ERROR_RESPONSE) {
				const [code, message] = payload as [number, string];
				pending.reject(new ServiceError(code, message));
			} else if (opcode !== pending.response) {
				pending.reject(
					new Error(
						`The ${this._options.name} service sent unexpected opcode ${opcode}.`
					)
				);
			} else {
				pending.resolve(payload);
			}
		}

		if (offset > 0) this._buffer = this._buffer.subarray(offset);
	}

	/**
	 * Fails the waiting requests when the connection closes, and delays reconnecting.
	 *
	 * @param socket The connection that closed.
	 */
	private _disconnect(socket: Socket): void {
		if (this._socket !== socket) return;

		this._socket = null;
		this._buffer = Buffer.alloc(0);
		this._connectionError = new Error(`The ${this._options.name} service connection closed.`);
		this._retryAfter = Date.now() + RECONNECT_DELAY_MS;
		this._rejectPending(this._connectionError);
	}

	/**
	 * Fails every waiting request.
	 *
	 * @param error The error to report.
	 */
	private _rejectPending(error: Error): void {
		for (const pending of this._pending.values()) {
			clearTimeout(pending.timeout);
			pending.reject(error);
		}

		this._pending.clear();
	}

	/**
	 * Picks the next request ID not in use.
	 *
	 * @returns The ID.
	 */
	private _createRequestId(): number {
		do {
			this._lastRequestId = (this._lastRequestId + 1) >>> 0;
		} while (this._pending.has(this._lastRequestId));

		return this._lastRequestId;
	}
}

/**
 * Works out where a service listens from its settings. A TCP address wins over the socket path.
 *
 * @param name The service's name, such as "media".
 * @param socketPath The service's socket setting, such as MEDIA_SOCKET.
 * @param tcp The service's TCP setting, such as MEDIA_TCP: `host:port`, or `[ipv6]:port`.
 * @param token The shared SERVICE_TOKEN.
 * @returns Where to connect.
 * @throws Error If the TCP address is invalid, or set without a token of at least 32 bytes.
 */
export function resolveServiceAddress(
	name: string,
	socketPath: string | undefined,
	tcp: string | undefined,
	token: string | undefined
): ServiceAddress {
	if (!tcp) return { path: socketPath ?? defaultSocketPath(name) };

	const match = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(tcp.trim());
	const port = Number(match?.[3]);

	if (!match || port < 1 || port > 65_535)
		throw new Error(`The ${name} TCP address must be host:port, not "${tcp}".`);
	if (!token || Buffer.byteLength(token) < 32 || Buffer.byteLength(token) > MAXIMUM_TOKEN_SIZE)
		throw new Error(
			`Connecting to the ${name} service over TCP needs SERVICE_TOKEN, 32 to 1024 bytes long.`
		);

	return { host: match[1] ?? match[2]!, port, token };
}

/**
 * Opens a connection to a service. Over TCP the token goes first, before any request, since the
 * service drops connections that don't start with it.
 *
 * @param address Where the service listens.
 * @returns The connecting socket.
 */
export function openServiceConnection(address: ServiceAddress): Socket {
	if ("path" in address) return createConnection(address.path);

	const socket = createConnection({ host: address.host, port: address.port });
	const token = Buffer.from(address.token);
	const handshake = Buffer.allocUnsafe(4 + token.length);

	handshake.writeUInt32BE(token.length, 0);
	handshake.set(token, 4);
	socket.setNoDelay(true);
	// Writes made before the connection opens are queued, so this still goes first.
	socket.write(handshake);

	return socket;
}

/**
 * Gets a service's default socket path on this platform.
 *
 * @param name The service's name, such as "media".
 * @returns The Unix socket path, or the Windows named pipe.
 */
function defaultSocketPath(name: string): string {
	return process.platform === "win32"
		? String.raw`\\.\pipe\repaint-` + name
		: `/run/repaint/${name}.sock`;
}
