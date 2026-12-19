/**
 * A field a plugin kind's evidence holds.
 */
export interface DashboardPluginField {
	/** Its name. */
	readonly name: string;

	/** What it holds. */
	readonly type: "text" | "integer" | "number" | "boolean";

	/** The only values a text field takes. */
	readonly values?: readonly string[];
}

/**
 * A kind an app declares in the server now.
 */
export interface DashboardPluginKind {
	/** The kind. */
	readonly kind: string;

	/** Its version. */
	readonly version: number;

	/** Its name. */
	readonly label: string;

	/** What it means. */
	readonly description: string;

	/** The line moderators see. */
	readonly display: string;

	/** Its evidence's fields. */
	readonly fields: readonly DashboardPluginField[];

	/** The weight the app suggests. */
	readonly weight: number;

	/** The lifetime the app suggests. */
	readonly expiresAfter: string;
}

/**
 * A plugin key, without its secret.
 */
export interface DashboardPluginKey {
	/** Its ID. */
	readonly id: string;

	/** Its name. */
	readonly name: string;

	/** The only kinds it may send. Empty allows all. */
	readonly kinds: readonly string[];

	/** Its own limit, or null for the server's. */
	readonly requestsPerMinute: number | null;

	/** When it was made. */
	readonly createdAt: number;

	/** Who made it. */
	readonly createdBy: string;

	/** When it stops working, where it was rotated. */
	readonly expiresAt: number | null;

	/** When it was revoked. */
	readonly revokedAt: number | null;

	/** When it was last used. */
	readonly lastUsedAt: number | null;

	/** Where it was last used from. */
	readonly lastIp: string | null;
}

/**
 * Where an app's notices go, and how the last went.
 */
export interface DashboardPluginWebhook {
	/** The address. */
	readonly url: string;

	/** When a notice last arrived. */
	readonly deliveredAt: number | null;

	/** When one last failed. */
	readonly failedAt: number | null;

	/** A short code of why. */
	readonly failure: string | null;
}

/**
 * An app connected to, or holding keys in, the server.
 */
export interface DashboardPluginApp {
	/** The app. */
	readonly id: string;

	/** When it was last heard from. */
	readonly heardAt: number | null;

	/** When it last sent a signal that was taken. */
	readonly signalAt: number | null;

	/** Signals taken today, UTC. */
	readonly accepted: number;

	/** Signals refused today, UTC. */
	readonly refused: number;

	/** Where its notices go. */
	readonly webhook: DashboardPluginWebhook | null;

	/** The kinds it declares. */
	readonly kinds: readonly DashboardPluginKind[];

	/** Its keys. */
	readonly keys: readonly DashboardPluginKey[];
}

/**
 * The Plugins page.
 */
export interface DashboardPlugins {
	/** The apps the instance registered. */
	readonly registered: readonly { readonly id: string; readonly name: string }[];

	/** The tier's plugin app limit. */
	readonly appLimit: number;

	/** The tier's requests a minute. */
	readonly requestLimit: number;

	/** Whether the instance can keep webhook secrets. */
	readonly canSetWebhooks: boolean;

	/** The apps. */
	readonly apps: readonly DashboardPluginApp[];
}

/**
 * A key made or rotated, shown this once, or why not.
 */
export type DashboardPluginKeyReply =
	| { readonly status: "issued"; readonly key: string; readonly keyId: string }
	| { readonly status: "refused"; readonly message: string };

/**
 * A webhook set, with its signing secret shown this once, or why not.
 */
export type DashboardPluginWebhookReply =
	| { readonly status: "set"; readonly secret: string }
	| { readonly status: "refused"; readonly message: string };

/**
 * How an app is doing, for the Overview.
 */
export interface DashboardPluginHealth {
	/** Its name. */
	readonly name: string;

	/** When it was last heard from. */
	readonly heardAt: number | null;

	/** Whether it's been quiet longer than the server allows. */
	readonly isQuiet: boolean;

	/** Signals taken today, UTC. */
	readonly accepted: number;

	/** Signals refused today, UTC. */
	readonly refused: number;

	/** Whether its notices are failing. */
	readonly isWebhookFailing: boolean;
}
