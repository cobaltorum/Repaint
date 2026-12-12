import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";

import { openServiceConnection, resolveServiceAddress } from "@lib/ServiceSocket.js";

const TOKEN = "a".repeat(32);

describe("resolveServiceAddress", () => {
	test("uses the socket path when no TCP address is set", () => {
		expect(resolveServiceAddress("media", "/tmp/media.sock", undefined, TOKEN)).toEqual({
			path: "/tmp/media.sock"
		});
	});

	test("prefers the TCP address, including IPv6 in brackets", () => {
		expect(
			resolveServiceAddress(
				"media",
				"/tmp/media.sock",
				"media.railway.internal:7103",
				TOKEN
			)
		).toEqual({ host: "media.railway.internal", port: 7103, token: TOKEN });
		expect(resolveServiceAddress("media", undefined, "[::1]:7103", TOKEN)).toEqual({
			host: "::1",
			port: 7103,
			token: TOKEN
		});
	});

	test("rejects bad addresses and missing or short tokens", () => {
		expect(() => resolveServiceAddress("media", undefined, "media", TOKEN)).toThrow();
		expect(() => resolveServiceAddress("media", undefined, "media:0", TOKEN)).toThrow();
		expect(() =>
			resolveServiceAddress("media", undefined, "media:7103", undefined)
		).toThrow();
		expect(() => resolveServiceAddress("media", undefined, "media:7103", "short")).toThrow();
	});
});

test("a TCP connection sends the token before anything else", async () => {
	const received = new Promise<Buffer>(resolve => {
		const server = createServer(socket => {
			socket.once("data", chunk => {
				resolve(Buffer.from(chunk));
				socket.destroy();
				server.close();
			});
		});

		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			// The server closes the connection once it has the token, so later errors are expected.
			openServiceConnection({ host: "127.0.0.1", port, token: TOKEN }).on(
				"error",
				() => void 0
			);
		});
	});

	const chunk = await received;

	expect(chunk.readUInt32BE(0)).toBe(32);
	expect(chunk.subarray(4, 36).toString()).toBe(TOKEN);
});
