/**
 * Checks streamed bodies before TanStack parses them, including chunked requests.
 * The original stream remains available to the server function on success.
 *
 * @param request The incoming request.
 * @param maximum The maximum accepted body size in bytes.
 * @returns Whether the body exceeds the limit or takes too long to arrive.
 */
export async function exceedsBodyLimit(request: Request, maximum: number): Promise<boolean> {
	if (!request.body) return false;

	const reader = request.clone().body!.getReader();
	let length = 0;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<never>((_, reject) => {
		timeout = setTimeout(() => reject(new Error("Request body timed out.")), 10_000);
	});

	try {
		while (true) {
			const chunk = await Promise.race([reader.read(), expired]);
			if (chunk.done) return false;
			length += chunk.value.byteLength;
			if (length > maximum) break;
		}
	} catch {
		/*
		 * An incomplete body cannot be passed to a server function.
		 */
	} finally {
		clearTimeout(timeout);
	}

	void reader.cancel().catch(() => undefined);
	void request.body.cancel().catch(() => undefined);
	return true;
}
