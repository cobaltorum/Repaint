/**
 * One grant of a tier, as the dashboard shows it.
 */
export interface DashboardTierGrant {
	/**
	 * The grant's ID.
	 */
	id: number;

	/**
	 * The tier granted.
	 */
	tier: number;

	/**
	 * Whether a key was redeemed or a developer set the tier.
	 */
	source: "Key" | "Manual";

	/**
	 * When the grant was made, as an ISO timestamp.
	 */
	createdAt: string;

	/**
	 * When the grant ends, as an ISO timestamp, or null when it's permanent.
	 */
	expiresAt: string | null;
}

/**
 * How much one store holds.
 */
export interface DashboardStoreUsage {
	/**
	 * The bytes the store uses.
	 */
	bytes: number;
}

/**
 * How much the message cache holds and what last happened to it.
 */
export interface DashboardMessageUsage extends DashboardStoreUsage {
	/**
	 * When the oldest cached message was sent, as an ISO timestamp, or null when none is cached.
	 */
	oldestCreatedAt: string | null;

	/**
	 * Whether new messages aren't being cached because storage is full.
	 */
	isFull: boolean;
}

/**
 * One tier limit, resolved for the server's tier.
 */
export interface DashboardLimit {
	/**
	 * How the limit is enforced: config, setting, record, retention, storage, or budget.
	 */
	kind: "config" | "setting" | "record" | "retention" | "storage" | "budget";

	/**
	 * The limit's name, such as "Automod rules".
	 */
	label: string;

	/**
	 * The unit shown after the value, such as "rules" or "days".
	 */
	unit: string;

	/**
	 * The limit on the server's tier. Infinity means no limit; it arrives as null over JSON, and
	 * the dashboard turns it back into Infinity when it loads the plan.
	 */
	value: number;

	/**
	 * The next tier that raises the limit, or null when none does.
	 */
	upgrade: {
		/**
		 * The tier's name.
		 */
		tierName: string;

		/**
		 * The limit on that tier.
		 */
		value: number;
	} | null;
}

/**
 * A server's tier, its grants, and how much of each limit it uses.
 */
export interface DashboardPlan {
	/**
	 * The server's tier.
	 */
	tier: number;

	/**
	 * The tier's name, such as "Swatch".
	 */
	tierName: string;

	/**
	 * Every tier limit, resolved for the server's tier, by limit key.
	 */
	limits: Record<string, DashboardLimit>;

	/**
	 * The server's active grants, highest tier first.
	 */
	grants: DashboardTierGrant[];

	/**
	 * How many open rows count toward each record limit.
	 */
	records: {
		/**
		 * Message reports waiting for review.
		 */
		open_message_reports: number;

		/**
		 * Ban requests waiting for review.
		 */
		pending_ban_requests: number;

		/**
		 * Accounts linked by alt patterns.
		 */
		account_links: number;

		/**
		 * Members whose profiles have fingerprints kept.
		 */
		account_fingerprints: number;
	};

	/**
	 * How much each store holds.
	 */
	storage: {
		/**
		 * The message cache, or null when its worker couldn't be reached.
		 */
		messages: DashboardMessageUsage | null;

		/**
		 * Transcripts.
		 */
		transcripts: DashboardStoreUsage;

		/**
		 * Saved transcript media.
		 */
		media: DashboardStoreUsage;

		/**
		 * Anomaly detection's signals, cases, and their history.
		 */
		detection: DashboardStoreUsage;
	};
}

/**
 * What a key grants, shown before it's redeemed.
 */
export interface DashboardKeyPreview {
	/**
	 * The tier the key grants.
	 */
	tier: number;

	/**
	 * The granted tier's name.
	 */
	tierName: string;

	/**
	 * How long the grant lasts, in milliseconds, or null when it's permanent.
	 */
	durationMs: number | null;

	/**
	 * The server's current tier.
	 */
	currentTier: number;
}

/**
 * The grant a redeemed key made.
 */
export interface DashboardRedemption {
	/**
	 * The tier granted.
	 */
	tier: number;

	/**
	 * The granted tier's name.
	 */
	tierName: string;

	/**
	 * When the grant ends, as an ISO timestamp, or null when it's permanent.
	 */
	expiresAt: string | null;
}
