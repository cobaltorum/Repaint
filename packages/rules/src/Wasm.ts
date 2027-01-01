/** What the WebAssembly files of crates/rules-wasm export. */
interface Exports {
	readonly memory: WebAssembly.Memory;
	reserve(length: number): number;
	call(request: number, length: number): bigint;
	release(answer: number, length: number): void;
}

/** Runs one of the Rust functions. Arguments and answers are copied as JSON. */
export type Call = <Answer>(name: string, ...values: readonly unknown[]) => Answer;

/** Connects to a loaded file. */
export function connect(instance: WebAssembly.Instance): Call {
	const wasm = instance.exports as unknown as Exports;

	return <Answer>(name: string, ...values: readonly unknown[]): Answer => {
		const request = new TextEncoder().encode(JSON.stringify([name, values]));
		const address = wasm.reserve(request.length);
		new Uint8Array(wasm.memory.buffer, address, request.length).set(request);

		const packed = wasm.call(address, request.length);
		const start = Number(packed & 0xffff_ffffn);
		const length = Number(packed >> 32n);
		const text = new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, start, length));
		wasm.release(start, length);

		const answer = JSON.parse(text) as { value: Answer } | { error: string };
		if ("error" in answer) throw new Error(answer.error);

		return answer.value;
	};
}
