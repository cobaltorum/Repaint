/**
 * The calls a service is running, so it can refuse calls over its limit and drain on stop.
 */
export class ActiveCalls {
	/**
	 * Each call's work, raced against its deadline.
	 */
	private readonly _calls = new Set<Promise<void>>();

	/**
	 * How many calls are running.
	 */
	public get size(): number {
		return this._calls.size;
	}

	/**
	 * Tracks a call until it finishes or its deadline passes, whichever comes first. A handler
	 * that hangs past its deadline stops counting, since its caller has given up.
	 *
	 * @param work The call's work. It must not reject.
	 * @param deadline Unix milliseconds after which the caller no longer waits.
	 */
	public track(work: Promise<void>, deadline: number): void {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const tracked = Promise.race([
			work,
			new Promise<void>(resolve => (timer = setTimeout(resolve, deadline - Date.now())))
		]).finally(() => {
			clearTimeout(timer);
			this._calls.delete(tracked);
		});
		this._calls.add(tracked);
	}

	/**
	 * Waits until every tracked call finished or reached its deadline.
	 */
	public async drain(): Promise<void> {
		await Promise.allSettled(this._calls);
	}
}
