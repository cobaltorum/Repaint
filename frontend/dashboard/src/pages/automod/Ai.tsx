import { loadChecks } from "@repaint/rules/browser";
import { Bell, FileSearch, Radar, Sparkles, UserRoundSearch, Workflow } from "lucide-react";
import { useEffect } from "react";
import { WithChecks } from "@/components/settings/Checks";
import {
	FeatureRow,
	SettingBox,
	SettingSection,
	SubpageHeader
} from "@/components/settings/Layout";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { AlertsReview } from "./ai/AlertsReview";
import { CustomSignals } from "./ai/CustomSignals";
import { Flows } from "./ai/Flows";
import { ContentScanning } from "./ai/ContentScanning";
import { MemberProfiles } from "./ai/MemberProfiles";
import { RiskAnalysis } from "./ai/RiskAnalysis";

/**
 * Auto Moderation › AI Auto Moderation, and its subpages.
 */
export function Ai({ path }: { readonly path: readonly string[] }) {
	// The subpages need them soon after.
	useEffect(() => void loadChecks().catch(() => undefined), []);

	return path[0] ? (
		<WithChecks>
			<Subpage path={path[0]} />
		</WithChecks>
	) : (
		<Overview />
	);
}

function Subpage({ path }: { readonly path: string }) {
	switch (path) {
		case "review":
			return <AlertsReview />;
		case "content":
			return <ContentScanning />;
		case "risk":
			return <RiskAnalysis />;
		case "profiles":
			return <MemberProfiles />;
		case "custom-signals":
			return <CustomSignals />;
		case "flows":
			return <Flows />;
		default:
			return <Overview />;
	}
}

function Overview() {
	const { workspace, draft, update } = useDraft();
	const detection = draft.detection;

	const risks = Object.values(detection.risk_analysis).filter(
		check => typeof check === "object" && "enabled" in check && check.enabled
	).length;
	const surfaces = Object.values(detection.account_content.surfaces).filter(Boolean).length;
	const flowLimit = workspace.limits.detection_flows;
	const signalLimit = workspace.limits.custom_signals;
	const customSignals = detection.content_analysis.custom_signals.length;

	return (
		<>
			<SubpageHeader title="AI Auto Moderation">
				<p className="text-[17px] text-muted-foreground">
					Signals about members, from scans of what they post, checks of who joins,
					and your plugins, add up to a score. Flows open a case when it climbs, and
					act on it or wait for a moderator.
				</p>
			</SubpageHeader>

			<SettingSection>
				<SettingBox
					title="Run AI Auto Moderation"
					description="While it's off, nothing new is checked. Open cases can still be reviewed."
					control={
						<Switch
							checked={detection.enabled}
							aria-label="Run AI Auto Moderation"
							onCheckedChange={checked =>
								update(config => void (config.detection.enabled = checked))
							}
						/>
					}
				/>
			</SettingSection>

			<SettingSection label="Where signals come from">
				<FeatureRow
					path="ai/content"
					icon={FileSearch}
					title="Content scanning"
					status={detection.content_analysis.enabled ? "On" : "Off"}
				/>
				<FeatureRow
					path="ai/custom-signals"
					icon={Sparkles}
					title="Custom signals"
					status={`${customSignals} of ${signalLimit}`}
					isWarning={customSignals > signalLimit}
				/>
				<FeatureRow
					path="ai/risk"
					icon={Radar}
					title="Risk analysis"
					status={risks ? `${risks} ${risks === 1 ? "check" : "checks"} on` : "Off"}
				/>
				<FeatureRow
					path="ai/profiles"
					icon={UserRoundSearch}
					title="Member profiles"
					status={surfaces ? `${surfaces} read` : "Off"}
				/>
			</SettingSection>

			<SettingSection label="What happens next">
				<FeatureRow
					path="ai/flows"
					icon={Workflow}
					title="Flows"
					status={`${detection.flows.length} of ${flowLimit}`}
					isWarning={detection.flows.length > flowLimit}
				/>
				<FeatureRow
					path="ai/review"
					icon={Bell}
					title="Alerts and review"
					status={detection.alerts.webhook ? "Alerts on" : "No alert channel"}
				/>
			</SettingSection>
		</>
	);
}
