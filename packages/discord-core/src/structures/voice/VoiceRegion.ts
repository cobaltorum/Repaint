/**
 * A voice region available to Discord voice channels.
 */
export type VoiceRegion = {
	/**
	 * The voice region identifier.
	 */
	id: string;

	/**
	 * The voice region name.
	 */
	name: string;

	/**
	 * Whether this region is optimal for the current client.
	 */
	optimal: boolean;

	/**
	 * Whether Discord has deprecated the region.
	 */
	deprecated: boolean;

	/**
	 * Whether this is a custom region.
	 */
	custom: boolean;
};
