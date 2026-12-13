import { describe, expect, test } from "bun:test";
import { SignalSource } from "@repaint/database";

import {
	BUILT_IN_CONTENT_KINDS,
	CONTENT_FLOW_ID,
	DetectionConfigSchema,
	activeCustomSignals,
	createContentFlow,
	createSignalKindRegistry,
	resolveSignalKind,
	serverSignalKinds,
	setContentScanning,
	validateSignal
} from "../../src/detection/index.js";
import {
	CHANNEL_ID,
	GUILD_ID,
	MEMBER_ID,
	MESSAGE_ID,
	NOW,
	REGISTRY,
	STRONG_KIND
} from "./Fixtures.js";

const TOXIC = { id: "toxic", name: "Toxic", instructions: "Look for insults." };
const SPAM = { id: "spam", name: "Spam", instructions: "Look for adverts." };

const settings = (...signals: Record<string, unknown>[]) =>
	DetectionConfigSchema.parse({ content_analysis: { custom_signals: signals } });

const parse = (value: Record<string, unknown>) => DetectionConfigSchema.safeParse(value);

describe("custom signal settings", () => {
	test("start counting on their own, however unsure Jev is", () => {
		expect(settings(TOXIC).content_analysis.custom_signals[0]).toEqual({
			...TOXIC,
			enabled: true,
			cutoff: 2,
			weight: 100,
			min_confidence: 0,
			expires_after: "24h",
			ask_when: "",
			only_when_asked: false,
			reads: "messages"
		});
	});

	test.each([
		["a hyphen, which a kind can't hold", { ...TOXIC, id: "too-rude" }],
		["the built-in signal's ID", { ...TOXIC, id: "filter_bypass" }],
		["the built-in signal's name", { ...TOXIC, name: "FILTER BYPASS" }],
		["a cutoff below the scale", { ...TOXIC, cutoff: 0 }],
		["a cutoff above the scale", { ...TOXIC, cutoff: 4.5 }]
	])("reject %s", (_, signal) => {
		expect(parse({ content_analysis: { custom_signals: [signal] } }).success).toBe(false);
	});

	test.each([
		["IDs", { ...SPAM, id: "toxic" }],
		["names, whatever their case", { ...SPAM, name: "toxic" }]
	])("reject repeated %s", (_, second) => {
		expect(parse({ content_analysis: { custom_signals: [TOXIC, second] } }).success).toBe(
			false
		);
	});

	test("are changed on the signal, not in the per-kind settings", () => {
		expect(
			parse({ signals: { "repaint.content.custom.toxic": { weight: 5 } } }).success
		).toBe(false);
	});
});

describe("a server's signal kinds", () => {
	const kind = "repaint.content.custom.toxic";

	test("include its own custom signals beside the built-in kinds", () => {
		const kinds = serverSignalKinds(REGISTRY, settings({ ...TOXIC, weight: 40 }), 10, 10);

		expect(kinds.get(kind)).toMatchObject({
			source: SignalSource.Content,
			label: "Toxic",
			weight: 40
		});
		expect(kinds.get(STRONG_KIND.kind)).toBe(STRONG_KIND);
	});

	test("never include another server's", () => {
		expect(serverSignalKinds(REGISTRY, settings(SPAM), 10, 10).get(kind)).toBeNull();
	});

	test("pause custom signals past the tier's limit", () => {
		const kinds = serverSignalKinds(REGISTRY, settings(SPAM, TOXIC), 1, 10);

		expect(kinds.get("repaint.content.custom.spam")).not.toBeNull();
		expect(kinds.get(kind)).toBeNull();
	});

	test("keep a turned-off custom signal from counting", () => {
		const definition = serverSignalKinds(
			REGISTRY,
			settings({ ...TOXIC, enabled: false }),
			10,
			10
		).get(kind)!;

		expect(resolveSignalKind(definition, undefined).enabled).toBe(false);
	});

	test("keep member content out of a custom signal's evidence", () => {
		const definition = serverSignalKinds(REGISTRY, settings(TOXIC), 10, 10).get(kind)!;
		const result = validateSignal({
			guildId: GUILD_ID,
			producer: { source: SignalSource.Content },
			input: {
				kind,
				subject: { type: "Message", id: MESSAGE_ID },
				memberId: MEMBER_ID,
				channelId: CHANNEL_ID,
				confidence: 0.9,
				evidence: { signal_id: "toxic", score: 3, cutoff: 2, text: "what they wrote" },
				content: { text: "what they wrote" }
			},
			definition,
			resolved: resolveSignalKind(definition, undefined),
			now: NOW
		});

		expect(result.ok && result.signal.evidence).toEqual({
			signal_id: "toxic",
			score: 3,
			cutoff: 2
		});
		expect(result.ok && result.signal.content).toEqual({ text: "what they wrote" });
	});
});

describe("the Content flow", () => {
	test("keeps one case per author, waits for a moderator, and expires the oldest", () => {
		const flow = createContentFlow();

		expect(flow).toMatchObject({
			id: CONTENT_FLOW_ID,
			case_subject: "member",
			overflow: "expire_oldest",
			listens: { sources: [SignalSource.Content] }
		});
		expect(flow.levels.map(level => level.review)).toEqual(["manual"]);
	});

	/** A flow of the server's own that receives these. */
	const ownFlow = (id: string, listens: Record<string, unknown>) => ({
		id,
		name: id,
		listens
	});

	const withFlows = (...flows: Record<string, unknown>[]) =>
		DetectionConfigSchema.parse({ flows });

	const riskFlows = (count: number) =>
		Array.from({ length: count }, (_, index) =>
			ownFlow(`risk-${index}`, { sources: [SignalSource.Risk] })
		);

	test("is added when scanning is first turned on", () => {
		const on = setContentScanning(settings(), true, 5)!;

		expect(on.content_analysis.enabled).toBe(true);
		expect(on.flows.map(flow => flow.id)).toEqual([CONTENT_FLOW_ID]);
		expect(DetectionConfigSchema.parse(on)).toEqual(on);
	});

	test("keeps the server's changes when scanning is turned off and on again", () => {
		const on = setContentScanning(settings(), true, 5)!;
		const changed = { ...on, flows: [{ ...on.flows[0]!, threshold: 50 }] };
		const off = setContentScanning(changed, false, 5)!;

		expect(off.content_analysis.enabled).toBe(false);
		expect(setContentScanning(off, true, 5)!.flows).toEqual(changed.flows);
	});

	test.each([
		["every content signal", { sources: [SignalSource.Content] }],
		["one custom signal", { kinds: ["repaint.content.custom.toxic"] }]
	])("is not added beside a flow of the server's own that receives %s", (_, listens) => {
		const server = withFlows(ownFlow("own", listens));

		expect(setContentScanning(server, true, 5)!.flows).toEqual(server.flows);
	});

	test("keeps scanning off when the tier has no room for it", () => {
		expect(setContentScanning(withFlows(...riskFlows(5)), true, 5)).toBeNull();
		expect(setContentScanning(withFlows(...riskFlows(4)), true, 5)!.flows).toHaveLength(5);
	});

	test("never stops scanning being turned off, or on beside a content flow, at the limit", () => {
		const full = withFlows(
			...riskFlows(4),
			ownFlow("own", { sources: [SignalSource.Content] })
		);

		expect(setContentScanning(full, true, 5)!.content_analysis.enabled).toBe(true);
		expect(setContentScanning(withFlows(...riskFlows(5)), false, 5)).not.toBeNull();
	});
});

describe("the custom signals content is checked for", () => {
	test("leave out paused and turned-off ones, so they cost no budget", () => {
		const config = settings({ ...SPAM, id: "off", name: "Off", enabled: false }, TOXIC, SPAM);

		expect(activeCustomSignals(config, 2).map(signal => signal.id)).toEqual(["toxic"]);
	});
});

describe("the built-in content kinds", () => {
	test("are accepted by every server, beside its own", () => {
		const kinds = serverSignalKinds(
			createSignalKindRegistry(BUILT_IN_CONTENT_KINDS),
			settings(),
			10,
			10
		);

		expect(kinds.get("repaint.content.openai")).not.toBeNull();
	});
});
