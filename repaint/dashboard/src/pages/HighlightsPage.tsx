import { TIERS, tierLimit, type TierId } from "@repaint/config/tiers";
import { CountInput, DelayInput } from "@/components/settings/Inputs";
import { PageHeader, SettingBox, SettingSection } from "@/components/settings/Layout";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { findPage } from "@/lib/Pages";

/**
 * Highlights: members follow words and get a DM when someone says one. The server chooses whether
 * they can, how many words each may follow, and how often one person can set them off.
 */
export function HighlightsPage() {
	const { workspace, draft, update } = useDraft();
	const page = findPage("highlights");
	const settings = draft.highlights;
	const tier = workspace.tier as TierId;
	const limit = tierLimit("highlight_patterns", tier);
	const higher = TIERS.find(entry => tierLimit("highlight_patterns", entry.id) > limit);

	if (!page) return null;

	return (
		<>
			<PageHeader icon={page.icon} title={page.title} description={page.description} />

			<SettingSection>
				<SettingBox
					title="Let members use highlights"
					description="Members follow words with /highlights and get a DM when someone says one in a channel they can see."
					control={
						<Switch
							checked={settings.enabled}
							aria-label="Let members use highlights"
							onCheckedChange={checked =>
								update(config => void (config.highlights.enabled = checked))
							}
						/>
					}
				/>
			</SettingSection>

			<SettingSection label="Limits">
				<SettingBox
					title="Words per member"
					description={`How many words or patterns each member can follow. Your plan allows up to ${limit}${higher ? `, and ${higher.name} up to ${tierLimit("highlight_patterns", higher.id)}` : ""}.`}
					control={
						<CountInput
							label="Words per member"
							value={settings.max_patterns}
							maximum={limit}
							onChange={value =>
								update(
									config => void (config.highlights.max_patterns = value)
								)
							}
						/>
					}
				/>
				<SettingBox
					title="Cooldown"
					description="After someone sets off a member's highlight, more messages from them don't notify that member again until this has passed."
					details={
						<div className="mt-3">
							<DelayInput
								label="Highlight cooldown"
								offLabel="No cooldown"
								// 0 is no cooldown, which the input shows as off.
								value={settings.notification_cooldown_ms || null}
								onChange={value =>
									update(
										config =>
											void (config.highlights.notification_cooldown_ms =
												value ?? 0)
									)
								}
							/>
						</div>
					}
				/>
			</SettingSection>
		</>
	);
}
