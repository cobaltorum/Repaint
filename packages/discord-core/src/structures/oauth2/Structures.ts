import type { OAuth2Scopes } from "@discordjs/core";
import type { PartialApplication } from "../applications/index.js";
import type { User } from "../users/index.js";

/**
 * OAuth2 credentials issued by Discord.
 */
export type OAuth2Token = {
	/**
	 * The issued access token.
	 */
	accessToken: string;

	/**
	 * The token type, normally `Bearer`.
	 */
	tokenType: string;

	/**
	 * The number of seconds until the access token expires.
	 */
	expiresIn: number;

	/**
	 * The refresh token when the grant issued one.
	 */
	refreshToken: string | null;

	/**
	 * The space-delimited scopes granted to the token.
	 */
	scope: string;
};

/**
 * The authorization associated with an OAuth2 bearer token.
 */
export type OAuth2Authorization = {
	/**
	 * The authorized application.
	 */
	application: PartialApplication;

	/**
	 * OAuth2 scopes granted to the token.
	 */
	scopes: OAuth2Scopes[];

	/**
	 * The time at which the authorization expires.
	 */
	expiresTimestamp: number;

	/**
	 * The date at which the authorization expires.
	 */
	expiresAt: Date;

	/**
	 * The authorizing user when the identify scope was granted.
	 */
	user: User | null;
};
