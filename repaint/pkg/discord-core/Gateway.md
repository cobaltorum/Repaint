# Gateway transports

discord-core connects to Discord through `WebSocketManager` by default. To keep gateway
connections alive while restarting application workers, run a standalone relay
and give workers a Redis gateway instead.

```ts
import { Client, WebSocketManager } from "@repaint/discord-core";
import { RedisPubSub, RedisStream } from "@repaint/discord-core/redis";

new Client({ intents });
new Client({ intents, gateway: new WebSocketManager() });
new Client({
	gateway: new RedisPubSub({ redis, namespace: "my-bot", shardIds: [0, 1] })
});
new Client({
	gateway: new RedisStream({ redis, namespace: "my-bot", shardIds: [0, 1] })
});
```

`redis` is an ioredis connection. Each adapter owns duplicate connections and leaves
that original connection open. Install `ioredis` when using `@repaint/discord-core/redis`; ordinary
discord-core imports do not load or require it.

The namespace must be unique to the application. Relay and worker must use the same
transport and namespace. Workers explicitly choose their shard IDs; discord-core does not
choose a deployment topology or distribute guild ownership for you.

## Running the relay

```ts
import { GatewayEvents, WebSocketManager } from "@repaint/discord-core";
import { GatewayRelay, RedisPubSub } from "@repaint/discord-core/redis";

const relay = new GatewayRelay({
	gateway: new WebSocketManager(),
	transport: new RedisPubSub({ redis, namespace: "my-bot" }),
	intents,
	shardIds: [0, 1],
	shardCount: 2
});

relay.on(GatewayEvents.GatewayError, event => {
	console.error(event.error);
	// The relay stops on a fatal error. Let your process supervisor restart it.
});

await relay.login(token);
```

The [relay](examples/redis/Relay.ts) and [worker](examples/redis/Worker.ts) examples
use `DISCORD_TOKEN` and `REDIS_URL`. Compile them as Node ESM using your application's
normal TypeScript tooling. Both need REST authentication, but only the relay opens
Discord gateway connections. Use `RedisStream` on both sides to retain dispatches.

One relay can own all shards or just a subset. A lease prevents two relays from
publishing for the same shard simultaneously. Publication checks ownership
atomically. A broker failure, sequence gap, or overflowing relay queue stops the
relay rather than silently discarding dispatches. Shutdown is terminal for a relay
instance; create another instance when restarting it.

## State and startup

Checkpoints use the structures' native `toJSON` and `fromJSON` support, including
normal store ownership indexes. They include identity, guilds, roles, members,
users, channels, threads, presences, and voice states. Who captures them depends on
the transport.

### Streams: workers own the state

With `RedisStream`, the relay keeps no cache at all; each worker holds the only copy
of its shards' state. A worker saves each shard's checkpoint, with the stream entry
it covers, to a per-shard key every `checkpointIntervalMs` (five minutes) and on
`destroy()`. A shard with no new dispatches since its last save is skipped. Saving
serializes the shard synchronously, so it briefly delays the worker's event loop.
`saveCheckpoints()` saves on demand.

On every new Discord session the relay records where its READY dispatch sits in the
stream. A starting worker restores, in order of preference:

1. Its in-process state, when it only lost its Redis connection. Missed dispatches
   are delivered as normal events.
2. Its saved checkpoint, when it belongs to the current session, replaying the stream
   from the checkpoint's entry.
3. The current session from its READY dispatch, when there is no usable checkpoint.
4. A new session. When the stream no longer holds the session's READY, the worker
   asks the relay to reconnect that one shard, waits for its READY, and rebuilds from
   it. Discord resends the shard's guilds, as on any new session.

Replays in cases 2 to 4 don't emit application events: those dispatches were handled
by an earlier worker or happened while none was running. A clean shutdown saves
exactly the last applied dispatch, so a deploy replays only what arrived during the
restart. After a crash, the worker replays from its last periodic checkpoint.

Keep `maxLength` large enough to hold more than `checkpointIntervalMs` of a shard's
dispatches, and the READY and guild burst of a new session; otherwise a crashed
worker needs a new Discord session. Reconnecting one shard requires the relay's
upstream to support it; the default `WebSocketManager` does with the in-process
sharding strategy.

### Pub/Sub: the relay keeps a mirror

`RedisPubSub` retains nothing, so its relay keeps one cache-only `Client` mirror per
shard and captures checkpoints from it. Message history is disabled in relay mirrors
by default. `GatewayRelay.state` accepts discord-core's normal retention policies. Current
entities are retained indefinitely by default, which costs more memory than a bot
with aggressive member/user eviction. Choose retention deliberately: a checkpoint can
only restore objects the mirror still retains. Worker retention remains independent.

Pub/Sub workers subscribe before requesting a checkpoint. The relay writes the checkpoint to
an expiring per-shard key and the worker reads it with `GET`, so large checkpoints
never pass through Pub/Sub output buffers. Workers synchronizing at the same boundary
share one stored checkpoint. Capturing a checkpoint still serializes the mirror
synchronously on the relay, so very large mirrors briefly delay its event loop.
The checkpoint includes a session
epoch and exact sequence boundary. Packets after that boundary are buffered while
state is restored. Startup synchronization does not emit historical application
events, including `Raw`. Cold starts require a reachable relay and begin at its
current checkpoint; this is not a durable application job queue.

`Ready` means all assigned shards have synchronized. Gateway cache handlers always
run in arrival order; direct WebSocket clients may receive application events during
initialization, so use `client.isReady()` if your handlers require aggregate readiness.

## Delivery guarantees

**Pub/Sub** provides ordered live delivery per shard, without retaining missed
messages. When the relay's Discord shard resumes, workers stay subscribed: the
shard becomes unready, Discord's replayed dispatches are applied as they arrive,
and the shard becomes ready again. A new Discord session or a broken worker
connection rebuilds cache state from a fresh checkpoint. Events missed while a
worker was disconnected from Redis are not re-executed.

**Streams** uses a separate retained stream per shard and independent `XREAD`
cursors. A warm worker reconnects from its last applied cursor, delivering missed
dispatches in order. If retention no longer covers that cursor, discord-core reports the
failure and restores from its checkpoint or the session, as described above. Redis persistence and replication are
configured on Redis itself; the adapter cannot make an unpersisted broker durable.

There is no global ordering between Discord shards. Cache updates and synchronous
listener invocation are ordered. Asynchronous listeners are not awaited before the
next dispatch. Advancing a stream cursor does not acknowledge application side
effects. Saved checkpoints carry a stream cursor across restarts, but only for state:
replayed dispatches are not re-delivered as events.

Multiple workers can independently receive the same shard. They will all receive
its live events, and with streams each saves its own checkpoint to the same key. Any
of them is a valid boundary, so the last writer wins. Application ownership, rolling handoff, and moderation-action
deduplication belong to the application; adapters do not promise exactly-once actions.

## Lifecycle and commands

`GatewayEvents` exposes `GatewayConnect`, `GatewayDisconnect`, `GatewaySyncStart`,
`GatewaySyncComplete`, `GatewayGap`, `GatewayError`, `ShardReady`, and `ShardResume`.
Each event includes its type, affected shard ID (or null for the whole transport),
and optional reason/error. A worker becomes unready when connectivity or continuity
is lost, and forwards the relay's per-shard transitions once synchronized. Relay
upstream errors reach workers as informational `GatewayError` events and do not
force a resynchronization. Relay watermarks continue during Discord resumes and
detect silent failures even when no messages arrive. `relay.on(Events.Debug, ...)`
receives upstream diagnostics and failed control-request details.

Use `client.gateway.send(shardId, payload)` for presence, voice-state, member-request,
and soundboard-request commands. Redis forwards these to the owning relay; it never
publishes the bot token. Authentication and heartbeat opcodes cannot be sent by workers.
`client.ping` reports the upstream Discord heartbeat latency, not Redis round-trip time.

`client.ws` is now an alias for the selected gateway. For direct low-level access,
use `WebSocketManager.manager` after connecting. discord-core no longer reorders pre-ready
packets or drops the oldest packet from an initialization queue; the old
`maxQueuedEvents` client option has been removed. Redis adapters provide explicit bounds.

## Limits and deployment

Both adapters accept `maxQueuedEvents` (10,000), `maxQueuedBytes` (64 MiB),
`maxPayloadBytes` (8 MiB), `maxCheckpointBytes` (256 MiB), `timeoutMs` (10 seconds),
`retryDelayMs` (one second), and `healthTimeoutMs` (20 seconds). Streams also accepts
`maxLength` (approximately 100,000 entries per shard) and `checkpointIntervalMs`
(five minutes). Relay heartbeat interval
defaults to five seconds and its ownership lease to fifteen seconds. Keep the
consumer health timeout comfortably above the relay interval.

`maxPayloadBytes` bounds each Pub/Sub frame. Keep it below Redis's
`client-output-buffer-limit pubsub` hard limit (32 MB by default), or Redis will
disconnect subscribers that receive a larger message. Relay checkpoints expire after
`timeoutMs`; worker checkpoints after a day, and session records after a week. A relay that crashes keeps its shard leases until they expire,
so a replacement relay may need to retry for up to `leaseTimeoutMs`.

The direct `WebSocketManager` requires intents, either through `ClientOptions.intents`
or its own options; pass an empty array to connect with no intents deliberately.

A worker's initial `login()` rejects if the relay is unavailable. After successful
startup, transport failures trigger bounded reconnect and synchronization attempts.
Listen for lifecycle errors and expose readiness to your process supervisor.

Redis carries private Discord data and application gateway commands. Use a private
network, suitable Redis ACLs, and TLS when needed. Namespaces separate routing, not
authorization. Anyone able to publish control requests in the namespace is trusted
to use that application's gateway. Raw dispatches can contain Discord session metadata.

## Other adapters

Implement the exported `Gateway` interface: `connect(context)`, `send(shardId,
payload)`, and `destroy()`, plus an optional `reconnect(shardId)` for relays whose
workers may request a new session. The context declares shard ownership, applies
ordered dispatches, restores, captures, and evicts shard state, and reports
lifecycle/heartbeat information.
Only signal `GatewaySyncComplete` after the shard's state is usable. `destroy()`
must stop callbacks and release owned resources. No Repaint modules are involved.
