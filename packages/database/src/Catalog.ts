// Written by scripts/Catalog.ts when Prisma generates. Don't edit it by hand.
import type { DB } from "./Schema.js";

/** The kind of value a column holds. */
export type CatalogKind =
	"text" | "int" | "bigint" | "float" | "bool" | "timestamp" | "enum" | "json" | "bytes";

/** One column of a table. */
export type CatalogColumn = {
	readonly kind: CatalogKind;
	/** The enum's name, for enum columns. */
	readonly enumName?: keyof typeof CatalogEnums;
	readonly isList: boolean;
	readonly isNullable: boolean;
	readonly hasDefault: boolean;
	readonly doc?: string;
};

/** One table. */
export type CatalogTable = {
	readonly doc?: string;
	/** The primary key's columns. */
	readonly key: readonly string[];
	readonly columns: { readonly [column: string]: CatalogColumn };
};

/** Every enum's values. */
export const CatalogEnums = {
	InfractionAction: ["Warn", "Mute", "Kick", "Ban", "Unmute", "Unban"],
	InfractionFlag: ["Automatic", "Native", "Quick"],
	BanRequestStatus: ["Pending", "Accepted", "Denied", "Disregarded", "Resolved"],
	MessageDeletionSource: ["Repaint", "Reviewer", "Moderator", "Bot", "Ban", "Author", "Unknown"],
	ReviewReminderKind: ["MessageReports", "BanRequests"],
	MessageReportAutoReason: ["AuthorBanned", "MessageDeleted", "Expired"],
	MessageReportStatus: ["Pending", "Resolved", "Disregarded", "AutoResolved", "AutoDisregarded"],
	UsageKind: ["Transcripts", "Media", "Detection"],
	TierGrantSource: ["Key", "Manual"],
	LimitOverrideSource: ["Developer"],
	EvidenceKind: ["Link", "Text", "Media"],
	CustomCommandRunStatus: [
		"Completed",
		"Failed",
		"CooledDown",
		"Denied",
		"InvalidArguments",
		"Errored",
		"Paused"
	],
	CustomCommandSessionKind: ["Prompt", "Schedule"],
	SignalSource: ["Content", "Risk", "Report", "Plugin"],
	DetectionSubjectType: ["Member", "Message", "Channel", "Server"],
	DetectionCaseStatus: ["Open", "Confirmed", "Dismissed", "AutoResolved", "Expired"],
	DetectionCloseReason: [
		"Reviewed",
		"FlowPolicy",
		"OverflowClosed",
		"OverflowExpired",
		"AgeLimit",
		"ClosedByStep",
		"Routed"
	],
	DetectionActorType: ["Moderator", "Flow", "Plugin", "System"],
	DetectionCaseEventType: [
		"Opened",
		"SignalAttached",
		"SignalsExpired",
		"BandRaised",
		"CoverageGap",
		"ActionsDecided",
		"ActionCompleted",
		"ActionUndone",
		"StatusChanged",
		"ModeratorAction",
		"Escalated",
		"Moved",
		"MoveRefused"
	],
	DetectionActionType: [
		"DeleteContent",
		"Infraction",
		"Escalate",
		"Route",
		"Notify",
		"Log",
		"AskJev"
	],
	DetectionActionStatus: ["Proposed", "Pending", "Running", "Succeeded", "Failed", "Cancelled"],
	DetectionUndoStatus: ["Pending", "Running", "Succeeded", "Skipped", "Failed"],
	DetectionGapReason: [
		"Timeout",
		"Unavailable",
		"MissingPermission",
		"OverBudget",
		"Unsupported",
		"StorageFull",
		"Failed",
		"Conditional",
		"NotEscalated",
		"SampledOut"
	],
	AuditKind: ["Punishment", "Deletion", "Review", "Lock", "Change"],
	AuditActorType: ["Moderator", "Flow", "Automod", "Threshold", "JoinProtection", "Repaint"],
	ModerationSource: ["Moderator", "Automatic", "Native"],
	DetectionDepartureKind: ["Banned", "Unbanned", "Kicked"],
	ErasureStatus: ["Pending", "Completed", "Declined"]
} as const satisfies Record<string, readonly string[]>;

// Names every table and column Kysely knows, no more and no fewer.
type Checked = {
	readonly [Table in keyof DB]: Omit<CatalogTable, "columns"> & {
		readonly columns: { readonly [Column in keyof DB[Table]]-?: CatalogColumn };
	};
};

/** Every table, its key and its columns. */
export const Catalog = {
	BotError: {
		key: ["id"],
		columns: {
			id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "A deterministic identifier grouping the same failure within one UTC day."
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The guild that can view this failure."
			},
			title: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "A short explanation of what failed."
			},
			description: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The cause, without raw exception bodies or credentials."
			},
			solution: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Suggested steps for the server administrator."
			},
			operation: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The operation Repaint was attempting."
			},
			code: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The Discord error code or a known configuration failure code."
			},
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The affected channel, when known."
			},
			target_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The affected member or user, when known."
			},
			response_key: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The configured response that could not be delivered."
			},
			rule_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The automod rule that triggered the operation."
			},
			occurrences: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Number of occurrences aggregated into this entry."
			},
			first_seen_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Time of the first occurrence in this group."
			},
			last_seen_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Time of the most recent occurrence."
			}
		}
	},
	Config: {
		key: ["id"],
		columns: {
			id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			data: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	AgeConfirmation: {
		doc: "A viewer's own confirmation that they're 18 or older, which the dashboard asks for before it\nshows flagged content. It's the one record that counts in every server, so it names none. No date\nof birth is kept.",
		key: ["user_id"],
		columns: {
			user_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			confirmed_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			method: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'How it was given, such as "dashboard".'
			},
			wording_version: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The version of the wording confirmed. Changed wording asks again."
			}
		}
	},
	UserConfig: {
		key: ["id"],
		columns: {
			id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			data: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	ApplicationCommandDeployment: {
		key: ["application_id"],
		columns: {
			application_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			command_hash: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			command_ids: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			deployed_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			commands: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	GuildApplicationCommandDeployment: {
		key: ["application_id", "guild_id"],
		columns: {
			application_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			command_hash: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			command_ids: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			deployed_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			commands: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	ServerMigration: {
		doc: "A server moved from Rhenium, with the command permissions it had there. Discord deletes those with\nRhenium's commands, and only someone in the server can set them again.",
		key: ["guild_id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			permissions: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Every permission override the server had, with each command's name. A null name is for the whole app."
			},
			locked: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Whether Repaint ignores the server until its permissions are set again."
			},
			imported_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			synced_by: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "Who set the permissions again."
			},
			synced_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			}
		}
	},
	Transcript: {
		key: ["id"],
		columns: {
			id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "A random identifier; the decryption key is never stored here."
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The guild that created this encrypted transcript."
			},
			payload: {
				kind: "bytes",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Nonce, encrypted compressed JSON, and authentication tag."
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "When the snapshot was generated."
			},
			expires_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "Retrieval stops at this time even before the cleanup job runs. Null means the transcript has no time\nlimit and stays until storage cleanup removes it."
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "The payload's size in bytes, counted toward the guild's transcript storage quota."
			}
		}
	},
	TranscriptMedia: {
		doc: "A transcript attachment saved in R2, shared by every transcript that shows it.",
		key: ["id"],
		columns: {
			id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The guild ID and attachment ID, joined by a colon."
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The guild whose media quota this counts toward."
			},
			r2_key: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The object's key in R2."
			},
			size: {
				kind: "bigint",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The object's size in bytes."
			},
			content_type: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The object's media type, when Discord gave one."
			},
			original_size: {
				kind: "bigint",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The attachment's size before it was cut down to fit the guild's limit, or null when it wasn't."
			},
			kept_seconds: {
				kind: "float",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "How many seconds of a trimmed video or audio file were kept."
			},
			duration_seconds: {
				kind: "float",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "How long the trimmed video or audio file was, in seconds, when known."
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "When the media was saved."
			}
		}
	},
	TranscriptMediaReference: {
		doc: "Links a transcript to a saved attachment it shows.",
		key: ["transcript_id", "media_id"],
		columns: {
			transcript_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			media_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	GuildStorageUsage: {
		doc: "How many bytes a guild stores in one store, updated with every write and delete.",
		key: ["guild_id", "kind"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			kind: {
				kind: "enum",
				enumName: "UsageKind",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			bytes: {
				kind: "bigint",
				isList: false,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	TierGrant: {
		doc: "One grant of a tier to a guild. A guild's tier is its highest grant that is neither expired nor revoked.",
		key: ["guild_id", "id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			tier: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The tier's ID."
			},
			source: {
				kind: "enum",
				enumName: "TierGrantSource",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			key_id: {
				kind: "int",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The key redeemed, when the grant came from one."
			},
			granted_by: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The developer who set the tier, or the member who redeemed the key."
			},
			note: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			expires_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "When the grant ends, or null when it's permanent."
			},
			revoked_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			}
		}
	},
	LimitOverride: {
		doc: "Raises one limit for a guild above its tier's value. A guild's limit is the highest of its tier's value and its overrides that are neither expired nor revoked.",
		key: ["id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			key: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'The limit\'s key, such as "transcript_storage_bytes".'
			},
			value: {
				kind: "float",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The limit's value while the override lasts."
			},
			source: {
				kind: "enum",
				enumName: "LimitOverrideSource",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			created_by: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The developer who set it."
			},
			note: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			expires_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "When the override ends, or null when it's permanent."
			},
			revoked_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			}
		}
	},
	TierKey: {
		doc: "A key that grants a tier when redeemed. Only a hash of the key is stored.",
		key: ["id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			code_hash: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "SHA-256 of the normalized key, as hex."
			},
			tier: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The tier's ID."
			},
			grant_duration_ms: {
				kind: "bigint",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "How long the grant lasts after redemption, or null for a permanent grant."
			},
			max_redemptions: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			redemption_count: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			created_by: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			note: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			redeemable_until: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "After this time the key can no longer be redeemed."
			},
			revoked_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			}
		}
	},
	ChannelLock: {
		doc: "A role's permission overwrite changed by a channel lock, kept so unlocking can restore it.",
		key: ["channel_id", "role_id"],
		columns: {
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The locked channel."
			},
			role_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The role whose overwrite the lock changed."
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The guild that owns the channel."
			},
			denied: {
				kind: "bigint",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The permissions the lock denied that the overwrite did not already deny."
			},
			allowed: {
				kind: "bigint",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The permissions the overwrite allowed before the lock removed them."
			},
			created: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Whether the lock created the overwrite, so unlocking can delete it once it is empty."
			},
			locked_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "When the channel was locked."
			}
		}
	},
	ReviewReminder: {
		doc: "When a server's review reminder for a feature last went, so it waits before the next.",
		key: ["guild_id", "kind"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The server."
			},
			kind: {
				kind: "enum",
				enumName: "ReviewReminderKind",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The feature the reminder is for."
			},
			sent_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "When the last reminder was claimed for sending."
			}
		}
	},
	AdaptiveSlowmode: {
		doc: "A channel whose slowmode adaptive slowmode raised, so it can lower it again after a restart.",
		key: ["channel_id"],
		columns: {
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The raised channel."
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The guild that owns the channel."
			},
			original_seconds: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The slowmode before it was raised, in seconds."
			},
			current_seconds: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The slowmode Repaint last set, in seconds."
			},
			raised_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "When the channel was first raised."
			},
			changed_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "When the slowmode last changed, raised or lowered."
			}
		}
	},
	ChannelLockExpiration: {
		doc: "When a timed channel lock ends on its own.",
		key: ["channel_id"],
		columns: {
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The locked channel."
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The guild that owns the channel."
			},
			expires_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "When the channel is unlocked."
			}
		}
	},
	LockdownExpiration: {
		doc: "When a timed server lockdown ends on its own.",
		key: ["guild_id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The guild in lockdown."
			},
			starting_channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The channel the lockdown was started from, where its end is announced."
			},
			expires_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "When the lockdown ends."
			}
		}
	},
	Highlight: {
		key: ["user_id", "guild_id"],
		columns: {
			user_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			patterns: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true
			},
			user_blacklist: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	HighlightChannelScope: {
		key: ["user_id", "guild_id", "channel_id"],
		columns: {
			user_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			type: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	QuickMute: {
		key: ["user_id", "guild_id", "reaction"],
		columns: {
			user_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			reaction: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			duration_ms: {
				kind: "bigint",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			reason: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			purge_amount: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	QuickPurge: {
		key: ["user_id", "guild_id", "reaction"],
		columns: {
			user_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			reaction: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			purge_amount: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	ThresholdRun: {
		key: ["id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			target_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			threshold_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	Infraction: {
		key: ["guild_id", "id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			audit_log_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			target_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			executor_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			expires_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			action: {
				kind: "enum",
				enumName: "InfractionAction",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			flag: {
				kind: "enum",
				enumName: "InfractionFlag",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reason: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			threshold_key: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			threshold_basis: {
				kind: "json",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			log_message_url: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			log_copy_urls: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	InfractionEvidence: {
		doc: "One piece of evidence attached to an infraction. Deleted with its infraction.",
		key: ["guild_id", "id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "A snowflake generated when the evidence is added."
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			infraction_id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			author_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The moderator who added it."
			},
			kind: {
				kind: "enum",
				enumName: "EvidenceKind",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			content: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "An http(s) URL for a link, the text itself, or a link to the message holding the files."
			},
			message_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The evidence channel's message holding its files."
			},
			attachment_ids: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true,
				doc: "Which of that message's files are this evidence's."
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	EvidenceMessage: {
		doc: "A message in a server's evidence channel holding an infraction's files. It isn't deleted with\nits infraction, so that its files still can be.",
		key: ["guild_id", "message_id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			message_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			webhook_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The webhook that sent it, the only one that can edit it."
			},
			infraction_id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			attachment_ids: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: false,
				doc: "The files Repaint keeps on it. Ones no evidence lists anymore are deleted."
			},
			erase: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Whether its unlisted files go whatever the server chose, for a person's erasure request."
			},
			attempts: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "How many times in a row deleting its files failed."
			},
			retry_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "When deleting its files may be tried again."
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	InfractionRemovalJob: {
		key: ["guild_id", "id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			target_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			expires_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			infraction_id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			infraction_action: {
				kind: "enum",
				enumName: "InfractionAction",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	ModeratorNote: {
		doc: "A private note a moderator left on a user. Notes are not infractions and never count\ntoward thresholds.",
		key: ["guild_id", "id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "A snowflake generated when the note is created."
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The guild the note belongs to."
			},
			target_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The user the note is about."
			},
			author_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The moderator who wrote the note."
			},
			content: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The note's text."
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "When the note was written."
			},
			updated_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "When the note was last edited, or null when it never was."
			}
		}
	},
	BanRequest: {
		key: ["guild_id", "id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			target_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			requested_by: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			requested_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			expires_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reason: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			status: {
				kind: "enum",
				enumName: "BanRequestStatus",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			review_message_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			review_reason: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			resolved_by: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			resolved_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			target_timed_out: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			infraction_id: {
				kind: "int",
				isList: false,
				isNullable: true,
				hasDefault: false
			}
		}
	},
	MessageReport: {
		key: ["guild_id", "id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			message_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			author_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			message_url: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			message_content: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			attachment_urls: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true
			},
			message_created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			message_edited_content: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The latest edit while the report waited. message_content keeps what was reported."
			},
			message_edited_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reference_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reference_channel_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reference_author_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reference_url: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reference_content: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reference_attachment_urls: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true
			},
			reference_created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reported_by: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			additional_reporters: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true
			},
			report_reason: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reported_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			auto_disregard_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			auto_reason: {
				kind: "enum",
				enumName: "MessageReportAutoReason",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "Why Repaint closed it by itself. Null for a moderator's review, and for reports from before this."
			},
			status: {
				kind: "enum",
				enumName: "MessageReportStatus",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			review_message_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			review_channel_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			message_deleted: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			message_deleted_by: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			message_deleted_source: {
				kind: "enum",
				enumName: "MessageDeletionSource",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "How the reported message was deleted. Null for reports from before this was recorded."
			},
			reference_deleted: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			reference_deleted_by: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reference_deleted_source: {
				kind: "enum",
				enumName: "MessageDeletionSource",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "How the message it replies to was deleted. Null for reports from before this was recorded."
			},
			resolved_by: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			resolved_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			}
		}
	},
	CustomCommandSession: {
		doc: "A custom command run saved to continue later: a prompt waiting for a button, or scheduled steps.",
		key: ["id"],
		columns: {
			id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			command_name: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			definition_hash: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "A hash of the command's definition; a changed command can't continue an old session."
			},
			kind: {
				kind: "enum",
				enumName: "CustomCommandSessionKind",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			step_path: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'The path of the step that paused, such as "steps.4".'
			},
			values: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Every variable value at the time it paused."
			},
			executor_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			message_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The prompt message, when it was sent to a channel."
			},
			allowed_user_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The only member who may press the prompt's buttons, or null for anyone with access."
			},
			pressed_by: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true,
				doc: "The members who pressed a prompt that takes one press per member."
			},
			due_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "When the prompt expires, or when the scheduled steps run."
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	CustomCommandValue: {
		doc: "A value custom commands stored for a server or one of its members.",
		key: ["guild_id", "scope_id", "key"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			scope_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'The member\'s ID, or "server" for server-wide values.'
			},
			key: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			value: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			updated_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	CustomCommandRun: {
		doc: "One run of a custom command, kept to explain what happened.",
		key: ["guild_id", "id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			command_name: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			executor_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			executor_name: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The member's username when it ran."
			},
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			status: {
				kind: "enum",
				enumName: "CustomCommandRunStatus",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			message: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "Why the run ended early, when it did."
			},
			step_path: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: 'The path of the step that ended the run, such as "steps.2.then.0".'
			},
			steps_run: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			duration_ms: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	DetectionSignal: {
		doc: "One observation about one subject.",
		key: ["guild_id", "id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			source: {
				kind: "enum",
				enumName: "SignalSource",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			producer: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: '"content", "risk", "report", or "plugin:" and the app\'s ID. Retry keys are unique per producer.'
			},
			plugin_app_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			kind: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'The namespaced kind, such as "repaint.content.category".'
			},
			subject_type: {
				kind: "enum",
				enumName: "DetectionSubjectType",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			subject_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			member_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The member the subject is or belongs to, such as a message's author."
			},
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The channel a message subject is in."
			},
			related: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Other subjects the signal points at."
			},
			confidence: {
				kind: "float",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			fallback: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Whether a fallback model produced the result."
			},
			evidence: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Structured details that hold no member content."
			},
			content: {
				kind: "json",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "Content-bearing evidence, such as message text. It follows the age-gate rule."
			},
			content_removed_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			observed_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			expires_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "When the signal stops counting toward a score."
			},
			idempotency_key: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			plugin_kind_version: {
				kind: "int",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The version of a plugin's kind the signal was made for."
			},
			used_by_flows: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true,
				doc: "The flows that attached this signal to a case. It never counts for them again."
			},
			facts: {
				kind: "json",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "What conditions can read about its member and channel, as they were. Null where nothing\nasked."
			},
			routed_to: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true,
				doc: "Flows it was routed to, which receive it whatever they listen to."
			},
			route_hops: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "How many times it has been routed."
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The bytes this signal counts toward the guild's detection storage, content included."
			},
			content_size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "How many of those bytes are content, freed when the content is removed."
			}
		}
	},
	DetectionCase: {
		doc: 'The open question "is something wrong with this subject?", for one flow.',
		key: ["guild_id", "id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			flow_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			flow_name: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The flow's name when the case opened."
			},
			subject_type: {
				kind: "enum",
				enumName: "DetectionSubjectType",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			subject_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			member_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The member the case is about, or whose message it is about."
			},
			status: {
				kind: "enum",
				enumName: "DetectionCaseStatus",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			score: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			peak_score: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			band: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The alert band of the current score."
			},
			alerted_band: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The highest band already alerted, so a score that dips and recovers does not alert again."
			},
			level_score: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "The minimum score of the highest action level decided, or 0 when none applied."
			},
			held_level: {
				kind: "int",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "A level whose conditions couldn't all be read, which never acts by itself."
			},
			waits_for_review: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Whether it never acts or closes by itself: a moderator moved or flagged it, or a step\nescalated it."
			},
			escalated_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "When a flow's step escalated it."
			},
			opened_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			updated_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			next_expiry_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "When the next counted signal expires and the score must be worked out again."
			},
			closed_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			closed_by_type: {
				kind: "enum",
				enumName: "DetectionActorType",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			closed_by_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			close_reason: {
				kind: "enum",
				enumName: "DetectionCloseReason",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionCaseSignal: {
		doc: "A signal attached to a case, with the weight it had when it attached.",
		key: ["guild_id", "case_id", "signal_id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			case_id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			signal_id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			flow_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			weight: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			attached_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionCaseEvent: {
		doc: "One entry in a case's history. It never holds member content.",
		key: ["guild_id", "id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			case_id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			type: {
				kind: "enum",
				enumName: "DetectionCaseEventType",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			actor_type: {
				kind: "enum",
				enumName: "DetectionActorType",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			actor_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			status: {
				kind: "enum",
				enumName: "DetectionCaseStatus",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The case's status after the entry."
			},
			score: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The case's score after the entry."
			},
			band: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			data: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionAction: {
		doc: "Something a flow does about a case.",
		key: ["guild_id", "id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			case_id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			flow_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			level_score: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The minimum score of the level that decided it."
			},
			position: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Its place in the level's action list, which is the order actions run in."
			},
			type: {
				kind: "enum",
				enumName: "DetectionActionType",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			params: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			status: {
				kind: "enum",
				enumName: "DetectionActionStatus",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			undo_status: {
				kind: "enum",
				enumName: "DetectionUndoStatus",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			signal_ids: {
				kind: "int",
				isList: true,
				isNullable: false,
				hasDefault: false,
				doc: "The signals that caused it."
			},
			decided_by_type: {
				kind: "enum",
				enumName: "DetectionActorType",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			decided_by_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			infraction_id: {
				kind: "int",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The infraction the action issued."
			},
			error_code: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "Why the action or its undo failed, as a short code without raw exception text."
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			started_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			completed_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			undo_requested_by: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The moderator whose review asked for the undo."
			},
			undo_started_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			undone_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionGap: {
		doc: "An input that could not be checked. A gap is never evidence that nothing was wrong.",
		key: ["guild_id", "id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			signal_id: {
				kind: "int",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The signal that reported the gap, when one did."
			},
			producer: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			subject_type: {
				kind: "enum",
				enumName: "DetectionSubjectType",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			subject_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			member_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			input: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'What could not be read, such as "message_media".'
			},
			reason: {
				kind: "enum",
				enumName: "DetectionGapReason",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			observed_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionScanBudget: {
		doc: "How many Jev scans a server has used on one UTC day, so a restart doesn't give the budget back.",
		key: ["guild_id", "day"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			day: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'The UTC day, such as "2026-11-29".'
			},
			scans: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			account_scans: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "How many of them read members' profiles."
			}
		}
	},
	DetectionTokenBudget: {
		doc: "How many Jev input tokens a server has used in one UTC month, so its monthly AI budget holds\nacross restarts.",
		key: ["guild_id", "month"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			month: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'The UTC month, such as "2026-12".'
			},
			tokens: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			scans: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "How many Jev requests used them, for each server's average cost a scan."
			},
			notified: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "The highest share of the budget the server has been told about: 0, 80 or 100 (percent)."
			}
		}
	},
	DetectionAlert: {
		doc: "A case's alert in the server's alert channel. It outlives its case, so that whatever removes a\ncase's data can't leave the alert's copy of it behind.",
		key: ["guild_id", "case_id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			case_id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			webhook_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The webhook that posted it, which is the only one that can edit it."
			},
			message_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			band: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The band it was posted for. A higher one posts a new alert, with its mentions."
			},
			is_escalated: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Whether it was posted after the case was escalated."
			},
			shows_content: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Whether the message holds flagged text."
			},
			is_redacted: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Whether its content was removed because its channel stopped being age-restricted."
			},
			updated_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionAlertPause: {
		doc: "A server whose alerts are paused, because its alert channel can't be used.",
		key: ["guild_id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			problem: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			paused_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			is_noticed: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Whether the channel was told."
			},
			missed_case_ids: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true,
				doc: "The cases whose alerts were missed, each counted once."
			}
		}
	},
	AuditEntry: {
		doc: "One action in a server's audit log. It never holds what a message or a report said: a case,\nreport, ban request, or infraction is pointed to by its ID.",
		key: ["guild_id", "id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			kind: {
				kind: "enum",
				enumName: "AuditKind",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			action: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "A code naming the action, which the bot knows and the dashboard words."
			},
			actor_type: {
				kind: "enum",
				enumName: "AuditActorType",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			actor_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The moderator, flow, or rule, where the actor has an ID."
			},
			actor_name: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The flow's or rule's name as it was then, or the custom command's."
			},
			target_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The member or user it was done to."
			},
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reference_type: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: 'What it\'s about: "infraction", "case", "report", or "ban_request", with its ID.'
			},
			reference_id: {
				kind: "int",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			reason: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "A reason a moderator or the server's settings gave. Never one built from a message."
			},
			count: {
				kind: "int",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "How many messages, channels, or records it covered."
			},
			until: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "When what it did ends."
			},
			note: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "A few words of Repaint's own that the action alone doesn't say."
			}
		}
	},
	ModerationDay: {
		doc: "How often one moderator took one action on one UTC day. Counted as it happens and never lowered,\nso it outlasts the records it counted. It names no member and holds no reason.",
		key: ["guild_id", "day", "moderator_id", "action", "source"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			day: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'The UTC day, such as "2026-12-15".'
			},
			moderator_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Who did it, or empty for automatic actions, which are counted together."
			},
			action: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The audit log's code for the action."
			},
			source: {
				kind: "enum",
				enumName: "ModerationSource",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			count: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionProfile: {
		doc: "What a member's profile was last seen to hold, as keyed hashes, so that a change is noticed.",
		key: ["guild_id", "member_id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			member_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			key_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Which key the hashes were made under. Under another they count as none."
			},
			hashes: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Each switched-on surface's hash."
			},
			updated_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionProfileSweep: {
		doc: "How far reading a server's member list for fingerprints has come.",
		key: ["guild_id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			key_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			taken: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: false,
				doc: "The surfaces already taken of every member."
			},
			reading: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: false,
				doc: "The surfaces this read takes."
			},
			cursor: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The last member read."
			},
			started_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			finished_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			}
		}
	},
	DetectionName: {
		doc: "A name a member took, from when Repaint began keeping them.",
		key: ["guild_id", "id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			member_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			surface: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			value: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			value_hash: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			first_seen_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionWithheldValue: {
		doc: "The keyed hash of a profile value that was withheld, which is never sent again.",
		key: ["guild_id", "value_hash"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			value_hash: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionSkip: {
		doc: "Messages that weren't scanned, one row for each member, channel, hour, and reason.",
		key: ["guild_id", "id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			member_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			hour: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The hour the listed messages were posted in."
			},
			reason: {
				kind: "enum",
				enumName: "DetectionGapReason",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			part: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "Which of those rows this is, as each lists a limited number of messages."
			},
			message_ids: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	PluginKey: {
		doc: "A key one plugin app sends signals to one server with. Only a hash of its secret is kept.",
		key: ["guild_id", "id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			app_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			name: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			secret_hash: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			kinds: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true,
				doc: "The only kinds it may send. Empty allows all the app declares."
			},
			requests_per_minute: {
				kind: "int",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "Its own limit, no higher than the server's. Null takes the server's."
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			created_by: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			expires_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "When it stops working, as set when it was rotated."
			},
			revoked_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			last_used_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			last_ip: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			}
		}
	},
	PluginKindVersion: {
		doc: "A version of a kind an app declared with a server's key.",
		key: ["guild_id", "app_id", "kind", "version"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			app_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			kind: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			version: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			declaration: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The declaration: its label, display line, fields, and suggestions."
			},
			declared_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			superseded_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "When a newer version or a manifest without the kind replaced it. Signals made for it are\nstill accepted for a while."
			}
		}
	},
	PluginAppState: {
		doc: "When each plugin app was last heard from in a server, and what it sent that day.",
		key: ["guild_id", "app_id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			app_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			heard_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			signal_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			day: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'The UTC day the counts are for, such as "2026-12-05".'
			},
			accepted: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			refused: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	PluginWebhook: {
		doc: "Where a server has word of an app's cases sent, and the secret, encrypted, that signs it.",
		key: ["guild_id", "app_id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			app_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			url: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			secret: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			set_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			set_by: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			delivered_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			failed_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			failure: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "A short code of why the last delivery failed."
			},
			is_reported: {
				kind: "bool",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Whether its failing is in the Error Log since the last success."
			}
		}
	},
	PluginNotice: {
		doc: "Word of a case's change waiting to be sent to a plugin app.",
		key: ["guild_id", "app_id", "id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			app_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The history entry's ID, which later changes' come after."
			},
			payload: {
				kind: "json",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			attempts: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			next_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionFlowDay: {
		doc: "A flow's cases on one UTC day, kept after the cases are cleaned up. Counted in detection\nstorage.",
		key: ["guild_id", "flow_id", "day"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			flow_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			day: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			flow_name: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The flow's name when last counted, for one since renamed or deleted."
			},
			opened: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Cases opened that day."
			},
			closed_by_itself: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Cases closed that day, by how."
			},
			confirmed: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			false_positive: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			expired: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			moved: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			reviewed_15m: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true,
				doc: "Moderators' verdicts on waiting cases, by how long after opening."
			},
			reviewed_1h: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			reviewed_6h: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			reviewed_1d: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			reviewed_3d: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			reviewed_later: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionKindDay: {
		doc: "The cases of one UTC day that held a signal kind and that a moderator decided on.",
		key: ["guild_id", "kind", "day"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			kind: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			day: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			confirmed: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			false_positive: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionSkipDay: {
		doc: "How many skipped messages of a day are counted without being listed.",
		key: ["guild_id", "day", "reason"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			day: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'The UTC day, such as "2026-11-29".'
			},
			reason: {
				kind: "enum",
				enumName: "DetectionGapReason",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			messages: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionSkipTotal: {
		doc: "What a server's listed skipped messages take of detection storage, which has a share for them.",
		key: ["guild_id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			bytes: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionAccountLink: {
		doc: "Two accounts a server's alt pattern linked, kept until a moderator removes the link. It holds\nno text: the pattern, and where the message that named them is. Counted in detection storage.",
		key: ["guild_id", "id"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			first_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The two accounts, the lower ID first, so a pair is kept once."
			},
			second_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			pattern_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			pattern_name: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			channel_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			message_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	DetectionDeparture: {
		doc: "A banned account's names while a server compares them with joiners', and when someone was\nkicked or let back while it tells of quick returns. Rows count in detection storage.",
		key: ["guild_id", "user_id", "kind"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			user_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			kind: {
				kind: "enum",
				enumName: "DetectionDepartureKind",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			names: {
				kind: "text",
				isList: true,
				isNullable: false,
				hasDefault: true,
				doc: "A banned account's username, display name, and nickname."
			},
			avatar: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			avatar_print: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "A banned account's avatar reduced to a fingerprint, where avatars are compared."
			},
			at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			expires_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			size: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	},
	ErasureRequest: {
		doc: "Someone asking for their data to be erased, sent from paint.blue after signing in with Discord,\nwhich proves the account is theirs.",
		key: ["id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			user_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The Discord user, as Discord reported them at sign-in."
			},
			username: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			note: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "What they wrote with the request, if anything."
			},
			status: {
				kind: "enum",
				enumName: "ErasureStatus",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			due_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "When the law's month to answer runs out."
			},
			resolved_at: {
				kind: "timestamp",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			resolved_by: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The developer who resolved it."
			},
			resolution: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "What was erased, or why it was declined."
			}
		}
	},
	DevAuditEntry: {
		doc: "Everything done in the dev panel, by whom, for review. Nothing in the panel edits or deletes it.",
		key: ["id"],
		columns: {
			id: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: true
			},
			actor_id: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false,
				doc: "The developer's Discord user ID, or null for a sign-in attempt by someone else."
			},
			actor_name: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			action: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: 'What was done, such as "sql", "tier.set" or "sign_in.failed".'
			},
			detail: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The query run, or what changed."
			},
			ip: {
				kind: "text",
				isList: false,
				isNullable: true,
				hasDefault: false
			},
			created_at: {
				kind: "timestamp",
				isList: false,
				isNullable: false,
				hasDefault: true
			}
		}
	},
	IdCounter: {
		doc: "The last ID given out for each kind of record in each server, so their IDs count up from 1 in\nevery server instead of across all of them.",
		key: ["guild_id", "kind"],
		columns: {
			guild_id: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false
			},
			kind: {
				kind: "text",
				isList: false,
				isNullable: false,
				hasDefault: false,
				doc: "The table the IDs are for."
			},
			value: {
				kind: "int",
				isList: false,
				isNullable: false,
				hasDefault: false
			}
		}
	}
} as const satisfies Checked;

export type CatalogTableName = keyof typeof Catalog;
