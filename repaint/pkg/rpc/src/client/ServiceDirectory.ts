import { serviceKeys, inboxChannel } from "../Channels.js";
import type { Contract } from "../Contract.js";
import { RPC_ERROR_CODES, RpcError } from "../Errors.js";
import type { InstanceRecord, Transport } from "../Transport.js";

/**
 * How long a registry listing is reused before it's read again.
 */
const LISTING_CACHE_MS = 2_000;

/**
 * A registry listing and when it was read.
 */
interface Listing {
	/**
	 * Unix milliseconds when the registry was read.
	 */
	readAt: number;

	/**
	 * The live instances, shared by everyone asking while it's fresh.
	 */
	instances: Promise<InstanceRecord[]>;
}

/**
 * Knows which instances of each service are alive, and so where each call should go.
 */
export class ServiceDirectory {
	/**
	 * The latest listing of each service.
	 */
	private readonly _listings = new Map<string, Listing>();

	/**
	 * The next instance, per service, for calls without a route.
	 */
	private readonly _turns = new Map<string, number>();

	/**
	 * @param _transport Reads the registry.
	 * @param _namespace Isolates applications sharing one broker.
	 */
	public constructor(
		private readonly _transport: Transport,
		private readonly _namespace: string
	) {}

	/**
	 * Lists a service's live instances, reusing a listing younger than 2 seconds.
	 *
	 * @param service The service to list.
	 * @param isFresh Whether to read the registry again regardless.
	 * @returns The live instances.
	 */
	public list(service: string, isFresh = false): Promise<InstanceRecord[]> {
		const cached = this._listings.get(service);
		if (!isFresh && cached && Date.now() - cached.readAt < LISTING_CACHE_MS)
			return cached.instances;

		const instances = this._transport.instances(serviceKeys(this._namespace, service).registry);
		this._listings.set(service, { readAt: Date.now(), instances });
		instances.catch(() => this._listings.delete(service));
		return instances;
	}

	/**
	 * Picks the channel a call goes to. A routed call goes to its partition's channel, which only
	 * the partition's owner hears. Any other call goes to the next live instance's inbox.
	 *
	 * @param contract The contract being called.
	 * @param request The parsed request, which the route reads.
	 * @param isFresh Whether to read the registry again.
	 * @returns The channel, or null when no live instance can answer.
	 * @throws {RpcError} BAD_REQUEST when the route picks a partition that doesn't exist.
	 */
	public async findChannel(
		contract: Contract,
		request: unknown,
		isFresh: boolean
	): Promise<string | null> {
		const live = await this.list(contract.service, isFresh);
		if (!contract.route) return this._nextInbox(contract.service, live);

		const count = live.find(instance => instance.partitionCount > 0)?.partitionCount;
		if (!count) return null;

		const partition = contract.route(request, count);
		if (!Number.isInteger(partition) || partition < 0 || partition >= count)
			throw new RpcError(
				RPC_ERROR_CODES.BadRequest,
				`The route of "${contract.topic}" picked partition ${partition} of ${count}.`
			);
		return serviceKeys(this._namespace, contract.service).partition(partition);
	}

	/**
	 * Takes turns between a service's live instances.
	 *
	 * @param service The service being called.
	 * @param live Its live instances.
	 * @returns The next instance's inbox, or null when none is alive.
	 */
	private _nextInbox(service: string, live: InstanceRecord[]): string | null {
		if (!live.length) return null;
		const turn = this._turns.get(service) ?? 0;
		this._turns.set(service, turn + 1);
		return inboxChannel(this._namespace, live[turn % live.length]!.id);
	}
}
