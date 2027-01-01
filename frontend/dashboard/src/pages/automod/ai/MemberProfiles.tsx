import type { DetectionAccountSurfaces } from "@repaint/rules";
import { Reveal } from "@/components/message-editor/Parts";
import { SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { useDraft } from "@/lib/Draft";
import { AI_PARENT, Card, NumberRow, SwitchRow, useDetection } from "./Parts";

type Surface = keyof DetectionAccountSurfaces;

const SURFACES: Readonly<Record<Surface, { readonly name: string; readonly about?: string }>> = {
	username: { name: "Username" },
	display_name: { name: "Display name" },
	nickname: { name: "Nickname" },
	avatar: { name: "Avatar" },
	server_avatar: { name: "Server avatar" },
	avatar_decoration: {
		name: "Avatar decoration",
		about: "Discord's shop makes these, so little is likely to be found."
	},
	banner: {
		name: "Banner",
		about: "Read when a member joins or changes something else. A banner changed by itself may go unnoticed."
	},
	server_banner: { name: "Server banner" },
	server_tag: { name: "Server tag" },
	custom_status: { name: "Custom status" }
};

/** The surfaces that are pictures, read only while an alert channel is set. */
const PICTURES: readonly Surface[] = [
	"avatar",
	"server_avatar",
	"avatar_decoration",
	"banner",
	"server_banner"
];

/**
 * AI Auto Moderation › Member profiles: which parts of members' profiles are read.
 */
export function MemberProfiles() {
	const { workspace } = useDraft();
	const { detection, change } = useDetection();
	const account = detection.account_content;
	const surfaces = Object.keys(account.surfaces) as Surface[];
	const isOn = surfaces.some(surface => account.surfaces[surface]);
	const reasons = [
		!workspace.instance.hasAccountKey && "This Repaint instance can't read profiles.",
		!detection.content_analysis.enabled &&
			"Content scanning is off, so profiles aren't read.",
		!detection.content_analysis.filter_bypass.enabled &&
			!detection.content_analysis.custom_signals.some(
				signal => signal.reads !== "messages"
			) &&
			"No custom signal reads profiles and filter bypass is off, so nothing is checked.",
		PICTURES.some(surface => account.surfaces[surface]) &&
			!detection.alerts.webhook &&
			"Pictures are read only while an alert channel is set.",
		account.surfaces.custom_status &&
			!workspace.instance.readsStatuses &&
			"This Repaint instance doesn't read custom statuses."
	].filter((reason): reason is string => Boolean(reason));

	return (
		<>
			<SubpageHeader title="Member profiles" parents={AI_PARENT}>
				<p className="text-[17px] text-muted-foreground">
					Names, pictures and statuses are checked with your custom signals and
					filter bypass, as members join or change them.
				</p>
			</SubpageHeader>

			<Reveal isOpen={isOn && reasons.length > 0}>
				<div
					role="status"
					className="mb-6 grid gap-1 rounded-lg bg-warning/10 px-5 py-4 text-[15.5px]"
				>
					{reasons.map(reason => (
						<p key={reason}>{reason}</p>
					))}
				</div>
			</Reveal>

			<SettingSection label="What's read">
				<Card>
					{surfaces.map(surface => (
						<SwitchRow
							key={surface}
							title={SURFACES[surface].name}
							description={SURFACES[surface].about}
							checked={account.surfaces[surface]}
							onChange={checked =>
								change(
									next =>
										void (next.account_content.surfaces[surface] =
											checked)
								)
							}
						/>
					))}
				</Card>
			</SettingSection>

			<SettingSection label="How it's read">
				<Card>
					<NumberRow
						title="Share of scans for profiles"
						description="In percent of the day's scans, the minute's, and the queue."
						value={account.scan_share_percent}
						minimum={1}
						maximum={50}
						onChange={percent =>
							change(
								next =>
									void (next.account_content.scan_share_percent =
										percent)
							)
						}
					/>
					<NumberRow
						title="Keep name history for"
						description="In days."
						value={account.history_days}
						minimum={1}
						maximum={365}
						onChange={days =>
							change(next => void (next.account_content.history_days = days))
						}
					/>
					<SwitchRow
						title="Reuse answers for identical images"
						description="An image seen again within the hour gets the same answer without another scan."
						checked={account.reuse_images}
						onChange={checked =>
							change(
								next => void (next.account_content.reuse_images = checked)
							)
						}
					/>
				</Card>
			</SettingSection>
		</>
	);
}
