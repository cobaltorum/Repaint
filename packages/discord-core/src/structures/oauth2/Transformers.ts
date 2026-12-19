import type {
	RESTGetAPIOAuth2CurrentAuthorizationResult,
	RESTPostOAuth2AccessTokenResult
} from "@discordjs/core";
import type Client from "../../Client.js";
import { transformPartialApplication } from "../applications/index.js";
import type { OAuth2Authorization, OAuth2Token } from "./Structures.js";

/**
 * Token payload accepted by the OAuth2 token transformer.
 */
export type OAuth2TokenPayload = Omit<RESTPostOAuth2AccessTokenResult, "refresh_token"> & {
	/**
	 * The refresh token when the grant issued one.
	 */
	refresh_token?: string;
};

/**
 * Transforms OAuth2 access-token credentials.
 *
 * @param data The raw OAuth2 token result.
 * @returns The normalized OAuth2 token.
 */
export function transformOAuth2Token(data: OAuth2TokenPayload): OAuth2Token {
	return {
		accessToken: data.access_token,
		tokenType: data.token_type,
		expiresIn: data.expires_in,
		refreshToken: data.refresh_token ?? null,
		scope: data.scope
	};
}

/**
 * Transforms the authorization associated with an OAuth2 bearer token.
 *
 * @param client The client that owns the authorization.
 * @param data The raw current-authorization result.
 * @returns The normalized OAuth2 authorization.
 */
export function transformOAuth2Authorization(
	client: Client,
	data: RESTGetAPIOAuth2CurrentAuthorizationResult
): OAuth2Authorization {
	if (!data.application.id) {
		throw new TypeError("OAuth2 authorization application is missing its ID");
	}

	const application = {
		...data.application,
		id: data.application.id
	};
	const expiresTimestamp = Date.parse(data.expires);

	return {
		application: transformPartialApplication(client, application),
		scopes: data.scopes,
		expiresTimestamp,
		expiresAt: new Date(expiresTimestamp),
		user: data.user ? client.state.users.upsert(data.user.id, data.user) : null
	};
}
