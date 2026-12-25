import {
	createContentFlow,
	CONTENT_FLOW_ID,
	hasRunningContentFlow,
	receivesImageBackup,
	sendImageBackupTo,
	setContentScanning,
	setImageBackup
} from "@repaint/config/detection";
import { useState } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { EntityPicker } from "@/components/settings/Pickers";
import { SettingBox, SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { Select } from "@/pages/commands/editor/Fields";
import { Labeled } from "@/pages/moderation/Shared";
import { Row, useDictionaries } from "../Shared";
import {
	AI_PARENT,
	Card,
	ConditionField,
	CUTOFFS,
	NumberRow,
	SwitchRow,
	useDetection
} from "./Parts";

const PRIORITY_SCORES = Array.from({ length: 20 }, (_, index) => (index + 1) / 2).map(value => ({
	value: String(value),
	label: String(value)
}));

/**
 * AI Auto Moderation › Content scanning: which messages are sent to be checked, and how.
 */
export function ContentScanning() {
	const { workspace, update } = useDraft();
	const { detection, change } = useDetection();
	const [isRefused, setRefused] = useState(false);
	const words = useDictionaries("Words");
	const patterns = useDictionaries("Patterns");
	const scan = detection.content_analysis;
	const bypass = scan.filter_bypass;
	const flowLimit = workspace.limits.detection_flows;
	const runningFlows = detection.flows.slice(0, flowLimit).filter(flow => flow.enabled);
	const isIdle = scan.enabled && !hasRunningContentFlow(detection, flowLimit);

	return (
		<>
			<SubpageHeader title="Content scanning" parents={AI_PARENT}>
				<p className="text-[17px] text-muted-foreground">
					Sends messages to Jev, from TypeSafe, and to OpenAI's moderation to be
					checked. Nothing is sent while AI Auto Moderation is off.
				</p>
			</SubpageHeader>

			<SettingSection>
				<SettingBox
					title="Scan content"
					description="Turning this on adds a Content flow, unless a running flow already takes content."
					control={
						<Switch
							checked={scan.enabled}
							aria-label="Scan content"
							onCheckedChange={enabled => {
								const next = setContentScanning(
									detection,
									enabled,
									flowLimit
								);

								setRefused(next === null);
								if (!next) return;

								// Turning it back off takes away only a Content flow that turning it on just added.
								const isSaved = workspace.config.detection.flows.some(
									flow => flow.id === CONTENT_FLOW_ID
								);
								const untouched = JSON.stringify(createContentFlow());
								const flows =
									enabled || isSaved
										? next.flows
										: next.flows.filter(
												flow =>
													flow.id !== CONTENT_FLOW_ID ||
													JSON.stringify(flow) !== untouched
											);

								update(
									config =>
										void (config.detection = {
											...next,
											flows
										} as typeof config.detection)
								);
							}}
						/>
					}
					details={
						<Reveal isOpen={isRefused || isIdle}>
							<p
								role={isRefused ? "alert" : "status"}
								className={
									isRefused
										? "mt-3 text-[15px] text-destructive"
										: "mt-3 text-[15px] text-muted-foreground"
								}
							>
								{isRefused
									? `Scanning needs a flow that takes content, and all ${flowLimit} flows your plan allows are in use.`
									: "No running flow takes content, so nothing is scanned yet."}
							</p>
						</Reveal>
					}
				/>
			</SettingSection>

			<SettingSection label="How it scans">
				<Card>
					<SwitchRow
						title="Reuse results for reposted media"
						description="Images and videos posted without text get the result an identical post got shortly before, usually without using a scan. What was said around it isn't considered."
						checked={scan.reuse_results}
						onChange={checked =>
							change(
								settings =>
									void (settings.content_analysis.reuse_results =
										checked)
							)
						}
					/>
					<Row
						title="When behind, send text to Jev"
						description="While scans are behind, OpenAI checks text first. Lenient sends more of it on to Jev, strict less."
					>
						<Select
							label="When behind, send text to Jev"
							value={scan.gate_sensitivity}
							options={[
								{ value: "lenient", label: "Leniently" },
								{ value: "medium", label: "Normally" },
								{ value: "strict", label: "Strictly" }
							]}
							className="w-40"
							onChange={value =>
								change(
									settings =>
										void (settings.content_analysis.gate_sensitivity =
											value as typeof scan.gate_sensitivity)
								)
							}
						/>
					</Row>
					<Row
						title="Scan first at"
						description="Members whose confirmed cases add up to this are scanned first. Each case counts for less as it ages."
					>
						<Select
							label="Scan first at"
							value={String(scan.priority_threshold)}
							options={PRIORITY_SCORES}
							className="w-28"
							onChange={value =>
								change(
									settings =>
										void (settings.content_analysis.priority_threshold =
											Number(value))
								)
							}
						/>
					</Row>
					<NumberRow
						title="A case counts half after"
						description="In days."
						value={scan.priority_half_life_days}
						minimum={1}
						maximum={60}
						onChange={days =>
							change(
								settings =>
									void (settings.content_analysis.priority_half_life_days =
										days)
							)
						}
					/>
					<SwitchRow
						title="Share scans by risk"
						description="When more is posted than your scans cover, pick channels and messages by risk instead of in turn."
						checked={scan.sampling}
						onChange={checked =>
							change(
								settings =>
									void (settings.content_analysis.sampling = checked)
							)
						}
					/>
					<SwitchRow
						title="Scan edits"
						description="An edited message's new text is sent again."
						checked={scan.rescan_edits}
						onChange={checked =>
							change(
								settings =>
									void (settings.content_analysis.rescan_edits = checked)
							)
						}
					/>
					<SwitchRow
						title="Catch up on heated channels"
						description="When a channel turns heated, messages lately passed over there are scanned after all."
						checked={scan.rescan_hot_channels}
						onChange={checked =>
							change(
								settings =>
									void (settings.content_analysis.rescan_hot_channels =
										checked)
							)
						}
					/>
					<NumberRow
						title="Rescans per member a day"
						value={scan.rescans_per_member}
						minimum={1}
						maximum={100}
						onChange={count =>
							change(
								settings =>
									void (settings.content_analysis.rescans_per_member =
										count)
							)
						}
					/>
					<NumberRow
						title="Skipped messages may take"
						description="In percent of AI storage. Past it, the oldest are dropped and only a daily count is kept."
						value={scan.skipped_storage_percent}
						minimum={1}
						maximum={50}
						onChange={percent =>
							change(
								settings =>
									void (settings.content_analysis.skipped_storage_percent =
										percent)
							)
						}
					/>
				</Card>
			</SettingSection>

			<SettingSection label="Image backup">
				<SettingBox
					title="Back up image checks"
					description="When Jev can't check an image, OpenAI checks it for sexual and graphic content instead. An image neither could check is flagged for a moderator, up to 10 an hour."
					control={
						<Switch
							checked={scan.image_backup}
							aria-label="Back up image checks"
							onCheckedChange={enabled =>
								update(
									config =>
										void (config.detection = setImageBackup(
											detection,
											enabled,
											flowLimit
										) as typeof config.detection)
								)
							}
						/>
					}
					details={
						<Reveal isOpen={scan.image_backup}>
							<div className="mt-4 grid gap-5 border-t border-white/[0.06] pt-4">
								<Row
									title="Send results to"
									description="Its cases wait for a moderator, unless the flow lets fallback results act. A flow that takes all of content scanning gets them too."
								>
									<Select
										label="Send results to"
										value={
											runningFlows.find(receivesImageBackup)?.id ??
											""
										}
										options={[
											...(runningFlows.some(receivesImageBackup)
												? []
												: [
														{
															value: "",
															label: "Choose a flow"
														}
													]),
											...runningFlows.map(flow => ({
												value: flow.id,
												label: flow.name
											}))
										]}
										className="w-56"
										onChange={flowId =>
											flowId &&
											update(
												config =>
													void (config.detection =
														sendImageBackupTo(
															detection,
															flowId
														) as typeof config.detection)
											)
										}
									/>
								</Row>
							</div>
						</Reveal>
					}
				/>
			</SettingSection>

			<SettingSection label="What it scans">
				<Card>
					<div className="grid grid-cols-2 gap-5 max-sm:grid-cols-1">
						<Labeled title="Only in" description="Leave empty for every channel.">
							<EntityPicker
								label="Only scan in"
								noun="channel"
								value={scan.include_channels}
								channels={workspace.channels}
								maximum={250}
								onChange={ids =>
									change(
										settings =>
											void (settings.content_analysis.include_channels =
												ids)
									)
								}
							/>
						</Labeled>
						<Labeled title="Never in" description="Even inside a category above.">
							<EntityPicker
								label="Never scan in"
								noun="channel"
								value={scan.exclude_channels}
								channels={workspace.channels}
								maximum={250}
								onChange={ids =>
									change(
										settings =>
											void (settings.content_analysis.exclude_channels =
												ids)
									)
								}
							/>
						</Labeled>
					</div>
					<Labeled
						title="Never members with"
						description="Their messages are never scanned or sent along with others."
					>
						<EntityPicker
							label="Roles never scanned"
							noun="role"
							value={scan.immune_roles}
							roles={workspace.roles}
							maximum={25}
							onChange={ids =>
								change(
									settings =>
										void (settings.content_analysis.immune_roles =
											ids)
								)
							}
						/>
					</Labeled>
					<ConditionField
						title="Only read media when"
						description="Images and videos are read only on messages where this holds. Leave empty to read all media."
						value={scan.media_when}
						onChange={value =>
							change(
								settings =>
									void (settings.content_analysis.media_when = value)
							)
						}
					/>
				</Card>
			</SettingSection>

			<SettingSection
				label="Sent along with each message"
				note="More context helps Jev understand a message, and sends more of what was said."
			>
				<Card>
					<NumberRow
						title="Earlier messages in the channel"
						value={scan.context.recent_messages}
						minimum={0}
						maximum={20}
						onChange={count =>
							change(
								settings =>
									void (settings.content_analysis.context.recent_messages =
										count)
							)
						}
					/>
					<NumberRow
						title="Messages up the reply chain"
						value={scan.context.reply_chain}
						minimum={0}
						maximum={6}
						onChange={count =>
							change(
								settings =>
									void (settings.content_analysis.context.reply_chain =
										count)
							)
						}
					/>
					<NumberRow
						title="Earlier flagged messages"
						description="About the same member or channel."
						value={scan.context.earlier_flagged}
						minimum={0}
						maximum={10}
						onChange={count =>
							change(
								settings =>
									void (settings.content_analysis.context.earlier_flagged =
										count)
							)
						}
					/>
					<NumberRow
						title="Characters of each"
						value={scan.context.characters}
						minimum={100}
						maximum={1_000}
						onChange={count =>
							change(
								settings =>
									void (settings.content_analysis.context.characters =
										count)
							)
						}
					/>
				</Card>
			</SettingSection>

			<SettingSection label="Filter bypass">
				<SettingBox
					title="Check for filter bypass"
					description="Jev scores attempts to get your blocked words past a filter, such as misspellings, inserted symbols or look-alike letters. The words are sent with each message it checks."
					control={
						<Switch
							checked={bypass.enabled}
							aria-label="Check for filter bypass"
							onCheckedChange={checked =>
								change(
									settings =>
										void (settings.content_analysis.filter_bypass.enabled =
											checked)
								)
							}
						/>
					}
					details={
						<Reveal isOpen={bypass.enabled}>
							<div className="mt-4 grid gap-5 border-t border-white/[0.06] pt-4">
								<SwitchRow
									title="Use Discord AutoMod's words"
									description="The keywords and patterns of your Discord AutoMod rules count as blocked."
									checked={bypass.use_automod_rules}
									onChange={checked =>
										change(
											settings =>
												void (settings.content_analysis.filter_bypass.use_automod_rules =
													checked)
										)
									}
								/>
								<Labeled title="Blocked words">
									<EntityPicker
										label="Blocked word dictionaries"
										noun="dictionary"
										value={bypass.word_dictionaries}
										dictionaries={words}
										maximum={25}
										onChange={ids =>
											change(
												settings =>
													void (settings.content_analysis.filter_bypass.word_dictionaries =
														ids)
											)
										}
									/>
								</Labeled>
								<Labeled
									title="Blocked patterns"
									description="Jev reads them as descriptions of blocked text."
								>
									<EntityPicker
										label="Blocked pattern dictionaries"
										noun="dictionary"
										value={bypass.pattern_dictionaries}
										dictionaries={patterns}
										maximum={25}
										onChange={ids =>
											change(
												settings =>
													void (settings.content_analysis.filter_bypass.pattern_dictionaries =
														ids)
											)
										}
									/>
								</Labeled>
								<Row
									title="Signal at"
									description="How sure Jev must be, on its scale from 0 to 4."
								>
									<Select
										label="Signal at"
										value={String(bypass.cutoff)}
										options={CUTOFFS}
										className="w-32"
										onChange={value =>
											change(
												settings =>
													void (settings.content_analysis.filter_bypass.cutoff =
														Number(value))
											)
										}
									/>
								</Row>
								<ConditionField
									title="Only check when"
									description="Such as for members who joined in the last day. Leave empty to check every message."
									value={bypass.ask_when}
									onChange={value =>
										change(
											settings =>
												void (settings.content_analysis.filter_bypass.ask_when =
													value)
										)
									}
								/>
							</div>
						</Reveal>
					}
				/>
			</SettingSection>
		</>
	);
}
