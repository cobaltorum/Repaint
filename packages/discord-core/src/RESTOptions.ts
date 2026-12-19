/**
 * Options shared by REST requests.
 */
export interface ClientRESTRequestOptions {
	/**
	 * A signal that can cancel the request.
	 */
	signal?: AbortSignal;
}

/**
 * Options shared by REST-backed methods that can resolve a retained structure.
 */
export interface ClientRESTFetchOptions extends ClientRESTRequestOptions {
	/**
	 * Whether to skip retained state and request a fresh structure from Discord.
	 *
	 * @default false
	 */
	force?: boolean;
}

/**
 * Options for REST requests that support an audit-log reason.
 */
export interface ClientRESTAuditLogOptions extends ClientRESTRequestOptions {
	/**
	 * The reason recorded in the guild audit log.
	 */
	reason?: string;
}

/**
 * Options for webhook requests that may use a webhook token.
 */
export interface ClientWebhookRequestOptions extends ClientRESTRequestOptions {
	/**
	 * The webhook token used instead of bot authorization.
	 */
	token?: string;
}

/**
 * Options for webhook mutations that may include an audit-log reason.
 */
export interface ClientWebhookAuditLogOptions
	extends ClientRESTAuditLogOptions, ClientWebhookRequestOptions {}

/**
 * Query options for deleting a webhook message from a thread.
 */
export interface ClientWebhookMessageDeleteQuery {
	/**
	 * The thread containing the webhook message.
	 */
	thread_id?: string;
}

/**
 * Query options for Discord's computed channel permission endpoints.
 */
export interface ClientChannelPermissionsQuery {
	/**
	 * Whether Discord masks permissions when ViewChannel or voice/stage Connect
	 * is missing. Discord does not apply this masking to bot members.
	 *
	 * @default true
	 */
	implicit?: boolean;
}
