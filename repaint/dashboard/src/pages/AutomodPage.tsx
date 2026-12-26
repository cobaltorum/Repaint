import {
	BookOpen,
	Plug,
	ScanSearch,
	ShieldCheck,
	SlidersHorizontal,
	Timer,
	UserCheck
} from "lucide-react";
import { FeatureRow, PageHeader } from "@/components/settings/Layout";
import { useDraft } from "@/lib/Draft";
import { findPage } from "@/lib/Pages";
import { AdaptiveSlowmode } from "@/pages/automod/AdaptiveSlowmode";
import { Advanced } from "@/pages/automod/Advanced";
import { Ai } from "@/pages/automod/Ai";
import { Dictionaries } from "@/pages/automod/Dictionaries";
import { JoinProtection } from "@/pages/automod/JoinProtection";
import { Native } from "@/pages/automod/Native";
import { Plugins } from "@/pages/automod/Plugins";

/**
 * Auto Moderation, or one of its subpages.
 */
export function AutomodPage({ path }: { readonly path: readonly string[] }) {
	if (path[0] === "ai") return <Ai path={path.slice(1)} />;
	if (path[0] === "native") return <Native />;
	if (path[0] === "plugins") return <Plugins />;
	if (path[0] === "advanced") return <Advanced />;
	if (path[0] === "join-protection") return <JoinProtection />;
	if (path[0] === "slowmode") return <AdaptiveSlowmode />;
	if (path[0] === "dictionaries") return <Dictionaries />;

	return <AutomodHub />;
}

/**
 * Counts something, such as "3 rules" or "1 rule".
 */
function count(amount: number, noun: string, plural = `${noun}s`): string {
	return `${amount} ${amount === 1 ? noun : plural}`;
}

/**
 * A row for each part of Auto Moderation, with where it stands.
 */
function AutomodHub() {
	const { draft, update } = useDraft();
	const page = findPage("automod");
	const automod = draft.automod;
	const joins = draft.join_protection;
	const groups = draft.adaptive_slowmode.groups;
	const watched = groups.reduce((total, group) => total + group.channels.length, 0);
	const apps = draft.detection.plugins.apps.length;
	const mapped = automod.native_rules.length;

	if (!page) return null;

	return (
		<>
			<PageHeader icon={page.icon} title={page.title} description={page.description} />

			<nav aria-label="Auto Moderation" className="grid gap-3">
				<FeatureRow
					path="native"
					icon={ShieldCheck}
					title="Discord Native Auto Moderation"
					status={
						mapped
							? `${count(mapped, "Discord rule")} also ${mapped === 1 ? "runs" : "run"} Repaint's actions`
							: "Run Repaint's actions when Discord's own AutoMod rules trigger"
					}
				/>
				<FeatureRow
					path="advanced"
					icon={SlidersHorizontal}
					title="Advanced Auto Moderation"
					status={
						!automod.enabled
							? "Off: no message or name rules run"
							: automod.rules.length || automod.name_rules.length
								? `${count(automod.rules.length, "message rule")} and ${count(automod.name_rules.length, "name rule")}`
								: "Check messages and names for words, patterns, links and spam"
					}
					enabled={automod.enabled}
					onEnabled={checked =>
						update(config => void (config.automod.enabled = checked))
					}
				/>
				<FeatureRow
					path="ai"
					icon={ScanSearch}
					title="AI Auto Moderation"
					status={
						draft.detection.enabled
							? "On: weighing what it finds into cases for moderators"
							: "Off"
					}
					enabled={draft.detection.enabled}
					onEnabled={checked =>
						update(config => void (config.detection.enabled = checked))
					}
				/>
				<FeatureRow
					path="plugins"
					icon={Plug}
					title="Plugins"
					status={
						apps
							? `${count(apps, "app")} connected`
							: "Connect apps that send their own signals to AI Auto Moderation"
					}
				/>
				<FeatureRow
					path="join-protection"
					icon={UserCheck}
					title="Join Protection"
					status={
						joins.screen_joins && joins.detect_raids
							? "Screening new members and watching for raids"
							: joins.screen_joins
								? "Screening new members"
								: joins.detect_raids
									? "Watching for raids"
									: "Off: new members aren't screened and raids aren't watched for"
					}
				/>
				<FeatureRow
					path="slowmode"
					icon={Timer}
					title="Adaptive Slowmode"
					status={
						groups.length
							? `${count(groups.length, "group")} ${groups.length === 1 ? "watches" : "watch"} ${count(watched, "channel")}`
							: "Raise slowmode when channels get busy, and lower it once they calm down"
					}
				/>
				<FeatureRow
					path="dictionaries"
					icon={BookOpen}
					title="Dictionaries"
					status={
						draft.dictionaries.length
							? count(draft.dictionaries.length, "dictionary", "dictionaries")
							: "Lists of words, patterns and domains that rules share"
					}
				/>
			</nav>
		</>
	);
}
