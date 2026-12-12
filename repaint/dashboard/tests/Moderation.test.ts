import { expect, test } from "bun:test";
import { LOCK_PERMISSIONS } from "@repaint/config";
import { readChannelId } from "@/components/settings/Pickers";
import {
	describeQueue,
	LOCK_PERMISSION_GROUPS,
	readMessageId,
	describeThreshold,
	durationToMs,
	msToDuration
} from "@/lib/Moderation";

test("duration text reads like the bot reads it, and round-trips", () => {
	expect(durationToMs("3d")).toBe(259_200_000);
	expect(durationToMs("1 hour")).toBe(3_600_000);
	expect(durationToMs("90")).toBe(90_000);
	expect(durationToMs("soon")).toBeNull();
	expect(msToDuration(259_200_000)).toBe("3d");
	expect(msToDuration(5_400_000)).toBe("90m");
	expect(durationToMs(msToDuration(45_000))).toBe(45_000);
});

test("lockdown lists every permission a lock can take, once", () => {
	const listed = LOCK_PERMISSION_GROUPS.flatMap(group =>
		group.permissions.map(([name]) => name)
	);

	expect(listed.toSorted()).toEqual([...LOCK_PERMISSIONS].toSorted());
});

test("escalation rules read as sentences", () => {
	expect(
		describeThreshold({
			action: "Warn",
			type: "Manual",
			count: 3,
			time_window: 604_800_000,
			punishment_action: "Mute",
			punishment_duration: "1h"
		})
	).toBe("3 warnings within 7d: mute for 1h");
	expect(
		describeThreshold({
			action: "Mute",
			type: "Automatic",
			count: 1,
			punishment_action: "Ban",
			punishment_duration: null
		})
	).toBe("1 automatic mute: ban permanently");
});

test("readMessageId reads IDs and message links, and nothing else", () => {
	expect(readMessageId(" 123456789012345678 ")).toBe("123456789012345678");
	expect(
		readMessageId(
			"https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333"
		)
	).toBe("333333333333333333");
	expect(
		readMessageId("https://discord.com/channels/111111111111111111/222222222222222222")
	).toBe(null);
	expect(readMessageId("hello")).toBe(null);
});

test("readChannelId reads IDs, mentions and channel links, but not message links", () => {
	expect(readChannelId("222222222222222222")).toBe("222222222222222222");
	expect(readChannelId("<#222222222222222222>")).toBe("222222222222222222");
	expect(
		readChannelId("https://discord.com/channels/111111111111111111/222222222222222222")
	).toBe("222222222222222222");
	expect(
		readChannelId(
			"https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333"
		)
	).toBe(null);
	expect(readChannelId("general")).toBe(null);
});

test("describeQueue hides empty queues and shows the limit near it", () => {
	expect(describeQueue(0, 20, "open")).toBeNull();
	expect(describeQueue(3, 20, "open")).toBe("3 open");
	expect(describeQueue(16, 20, "open")).toBe("16 of 20 open");
	expect(describeQueue(20, 20, "open")).toBe("20 of 20 open");
});
