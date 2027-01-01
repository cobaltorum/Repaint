export const InfractionAction = {
	Warn: "Warn",
	Mute: "Mute",
	Kick: "Kick",
	Ban: "Ban",
	Unmute: "Unmute",
	Unban: "Unban"
} as const;
export type InfractionAction = (typeof InfractionAction)[keyof typeof InfractionAction];
export const InfractionFlag = {
	Automatic: "Automatic",
	Native: "Native",
	Quick: "Quick"
} as const;
export type InfractionFlag = (typeof InfractionFlag)[keyof typeof InfractionFlag];
export const BanRequestStatus = {
	Pending: "Pending",
	Accepted: "Accepted",
	Denied: "Denied",
	Disregarded: "Disregarded",
	Resolved: "Resolved"
} as const;
export type BanRequestStatus = (typeof BanRequestStatus)[keyof typeof BanRequestStatus];
export const MessageDeletionSource = {
	Repaint: "Repaint",
	Reviewer: "Reviewer",
	Moderator: "Moderator",
	Bot: "Bot",
	Ban: "Ban",
	Author: "Author",
	Unknown: "Unknown"
} as const;
export type MessageDeletionSource =
	(typeof MessageDeletionSource)[keyof typeof MessageDeletionSource];
export const ReviewReminderKind = {
	MessageReports: "MessageReports",
	BanRequests: "BanRequests"
} as const;
export type ReviewReminderKind = (typeof ReviewReminderKind)[keyof typeof ReviewReminderKind];
export const MessageReportAutoReason = {
	AuthorBanned: "AuthorBanned",
	MessageDeleted: "MessageDeleted",
	Expired: "Expired"
} as const;
export type MessageReportAutoReason =
	(typeof MessageReportAutoReason)[keyof typeof MessageReportAutoReason];
export const MessageReportStatus = {
	Pending: "Pending",
	Resolved: "Resolved",
	Disregarded: "Disregarded",
	AutoResolved: "AutoResolved",
	AutoDisregarded: "AutoDisregarded"
} as const;
export type MessageReportStatus = (typeof MessageReportStatus)[keyof typeof MessageReportStatus];
export const UsageKind = {
	Transcripts: "Transcripts",
	Media: "Media",
	Detection: "Detection"
} as const;
export type UsageKind = (typeof UsageKind)[keyof typeof UsageKind];
export const TierGrantSource = {
	Key: "Key",
	Manual: "Manual"
} as const;
export type TierGrantSource = (typeof TierGrantSource)[keyof typeof TierGrantSource];
export const LimitOverrideSource = {
	Developer: "Developer"
} as const;
export type LimitOverrideSource = (typeof LimitOverrideSource)[keyof typeof LimitOverrideSource];
export const EvidenceKind = {
	Link: "Link",
	Text: "Text",
	Media: "Media"
} as const;
export type EvidenceKind = (typeof EvidenceKind)[keyof typeof EvidenceKind];
export const CustomCommandRunStatus = {
	Completed: "Completed",
	Failed: "Failed",
	CooledDown: "CooledDown",
	Denied: "Denied",
	InvalidArguments: "InvalidArguments",
	Errored: "Errored",
	Paused: "Paused"
} as const;
export type CustomCommandRunStatus =
	(typeof CustomCommandRunStatus)[keyof typeof CustomCommandRunStatus];
export const CustomCommandSessionKind = {
	Prompt: "Prompt",
	Schedule: "Schedule"
} as const;
export type CustomCommandSessionKind =
	(typeof CustomCommandSessionKind)[keyof typeof CustomCommandSessionKind];
export const SignalSource = {
	Content: "Content",
	Risk: "Risk",
	Report: "Report",
	Plugin: "Plugin"
} as const;
export type SignalSource = (typeof SignalSource)[keyof typeof SignalSource];
export const DetectionSubjectType = {
	Member: "Member",
	Message: "Message",
	Channel: "Channel",
	Server: "Server"
} as const;
export type DetectionSubjectType = (typeof DetectionSubjectType)[keyof typeof DetectionSubjectType];
export const DetectionCaseStatus = {
	Open: "Open",
	Confirmed: "Confirmed",
	Dismissed: "Dismissed",
	AutoResolved: "AutoResolved",
	Expired: "Expired"
} as const;
export type DetectionCaseStatus = (typeof DetectionCaseStatus)[keyof typeof DetectionCaseStatus];
export const DetectionCloseReason = {
	Reviewed: "Reviewed",
	FlowPolicy: "FlowPolicy",
	OverflowClosed: "OverflowClosed",
	OverflowExpired: "OverflowExpired",
	AgeLimit: "AgeLimit",
	ClosedByStep: "ClosedByStep",
	Routed: "Routed"
} as const;
export type DetectionCloseReason = (typeof DetectionCloseReason)[keyof typeof DetectionCloseReason];
export const DetectionActorType = {
	Moderator: "Moderator",
	Flow: "Flow",
	Plugin: "Plugin",
	System: "System"
} as const;
export type DetectionActorType = (typeof DetectionActorType)[keyof typeof DetectionActorType];
export const DetectionCaseEventType = {
	Opened: "Opened",
	SignalAttached: "SignalAttached",
	SignalsExpired: "SignalsExpired",
	BandRaised: "BandRaised",
	CoverageGap: "CoverageGap",
	ActionsDecided: "ActionsDecided",
	ActionCompleted: "ActionCompleted",
	ActionUndone: "ActionUndone",
	StatusChanged: "StatusChanged",
	ModeratorAction: "ModeratorAction",
	Escalated: "Escalated",
	Moved: "Moved",
	MoveRefused: "MoveRefused"
} as const;
export type DetectionCaseEventType =
	(typeof DetectionCaseEventType)[keyof typeof DetectionCaseEventType];
export const DetectionActionType = {
	DeleteContent: "DeleteContent",
	Infraction: "Infraction",
	Escalate: "Escalate",
	Route: "Route",
	Notify: "Notify",
	Log: "Log",
	AskJev: "AskJev"
} as const;
export type DetectionActionType = (typeof DetectionActionType)[keyof typeof DetectionActionType];
export const DetectionActionStatus = {
	Proposed: "Proposed",
	Pending: "Pending",
	Running: "Running",
	Succeeded: "Succeeded",
	Failed: "Failed",
	Cancelled: "Cancelled"
} as const;
export type DetectionActionStatus =
	(typeof DetectionActionStatus)[keyof typeof DetectionActionStatus];
export const DetectionUndoStatus = {
	Pending: "Pending",
	Running: "Running",
	Succeeded: "Succeeded",
	Skipped: "Skipped",
	Failed: "Failed"
} as const;
export type DetectionUndoStatus = (typeof DetectionUndoStatus)[keyof typeof DetectionUndoStatus];
export const DetectionGapReason = {
	Timeout: "Timeout",
	Unavailable: "Unavailable",
	MissingPermission: "MissingPermission",
	OverBudget: "OverBudget",
	Unsupported: "Unsupported",
	StorageFull: "StorageFull",
	Failed: "Failed",
	Conditional: "Conditional",
	NotEscalated: "NotEscalated",
	SampledOut: "SampledOut"
} as const;
export type DetectionGapReason = (typeof DetectionGapReason)[keyof typeof DetectionGapReason];
export const AuditKind = {
	Punishment: "Punishment",
	Deletion: "Deletion",
	Review: "Review",
	Lock: "Lock",
	Change: "Change"
} as const;
export type AuditKind = (typeof AuditKind)[keyof typeof AuditKind];
export const AuditActorType = {
	Moderator: "Moderator",
	Flow: "Flow",
	Automod: "Automod",
	Threshold: "Threshold",
	JoinProtection: "JoinProtection",
	Repaint: "Repaint"
} as const;
export type AuditActorType = (typeof AuditActorType)[keyof typeof AuditActorType];
export const ModerationSource = {
	Moderator: "Moderator",
	Automatic: "Automatic",
	Native: "Native"
} as const;
export type ModerationSource = (typeof ModerationSource)[keyof typeof ModerationSource];
export const DetectionDepartureKind = {
	Banned: "Banned",
	Unbanned: "Unbanned",
	Kicked: "Kicked"
} as const;
export type DetectionDepartureKind =
	(typeof DetectionDepartureKind)[keyof typeof DetectionDepartureKind];
export const ErasureStatus = {
	Pending: "Pending",
	Completed: "Completed",
	Declined: "Declined"
} as const;
export type ErasureStatus = (typeof ErasureStatus)[keyof typeof ErasureStatus];
