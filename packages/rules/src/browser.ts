import type { Detection, DetectionFlow, RiskCheck, VariableDefinitions } from "./index.js";
import type { Checked } from "./Types.js";
import { connect, type Call } from "./Wasm.js";

let loaded: Call | null = null;
let loading: Promise<void> | null = null;

const file = new URL("../wasm/browser.wasm", import.meta.url);

/**
 * Loads the checks, which the functions below need first. Pages that use them wait for this. It's
 * the same promise each time, so React can wait for it while rendering.
 */
export function loadChecks(): Promise<void> {
	loading ??= load().catch((error: unknown) => {
		// Pages see this failure before another attempt can start.
		setTimeout(() => (loading = null), 5_000);
		throw error;
	});
	return loading;
}

async function load(): Promise<void> {
	const { instance } = await WebAssembly.instantiate(await read());
	loaded = connect(instance);
}

async function read(): Promise<BufferSource> {
	// Servers render the same pages, and fetch can't open their files.
	if (file.protocol === "file:") {
		const { readFile } = await import(/* @vite-ignore */ "node:fs/promises");
		return readFile(file);
	}

	const response = await fetch(file);
	if (!response.ok) throw new Error("The settings checks couldn't be loaded.");
	return response.arrayBuffer();
}

function call<Answer>(name: string, ...values: readonly unknown[]): Answer {
	if (!loaded) throw new Error("The settings checks haven't been loaded.");
	return loaded<Answer>(name, ...values);
}

/** Checks a detection flow and fills in what's missing. */
export function checkFlow(flow: unknown): Checked<DetectionFlow> {
	return call("checkFlow", flow);
}

/** Says what's wrong with a condition for scanning messages, or null when nothing is. */
export function checkScanCondition(condition: string): string | null {
	return call("checkScanCondition", condition);
}

/** Checks an expression against the variables it can use, and works out the type of its value. */
export function checkExpression(
	source: string,
	variables: VariableDefinitions
): { readonly type: { readonly base: string } } | { readonly problem: string } {
	return call("checkExpression", source, variables);
}

/** Whether a flow that's turned on, within the plan's limit, acts on what scanning finds. */
export function hasContentFlow(detection: Detection, flowLimit: number): boolean {
	return call("hasContentFlow", detection, flowLimit);
}

/** Turns message scanning on or off, or gives null when there's no room for the flow it needs. */
export function setContentScanning(
	detection: Detection,
	enabled: boolean,
	flowLimit: number
): Detection | null {
	return call("setContentScanning", detection, enabled, flowLimit);
}

/** Turns the backup image check on or off. */
export function setImageBackup(
	detection: Detection,
	enabled: boolean,
	flowLimit: number
): Detection {
	return call("setImageBackup", detection, enabled, flowLimit);
}

/** Whether a flow gets what the backup image check finds. */
export function receivesImageBackup(flow: DetectionFlow): boolean {
	return call("receivesImageBackup", flow);
}

/** Sends what the backup image check finds to one flow only. */
export function sendImageBackupTo(detection: Detection, flowId: string): Detection {
	return call("sendImageBackupTo", detection, flowId);
}

/** Turns a risk check on or off, or gives null when there's no room for the flow it needs. */
export function setRiskCheck(
	detection: Detection,
	check: RiskCheck,
	enabled: boolean,
	flowLimit: number
): Detection | null {
	return call("setRiskCheck", detection, check, enabled, flowLimit);
}
