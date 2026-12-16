<div align="center">
	<a href="../../../README.md"><img src="../../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/rpc</h1>
	<p>
		Part of <a href="../../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

Typed calls between services over Redis Pub/Sub. Write a contract once, share it, and get typed, validated calls on both sides.

```ts
import { createMicroservice, createRpcClient, defineContract } from "@repaint/rpc";
import { RedisTransport } from "@repaint/rpc/redis";
import { z } from "zod";

export const doubler = defineContract({
	topic: "math.double",
	request: z.object({ n: z.number() }),
	response: z.object({ result: z.number() })
});

const service = createMicroservice({
	transport: new RedisTransport({ host: "localhost", port: 6379 })
}).handler(doubler, async ({ request }) => ({ result: request.n * 2 }));
await service.start();

const client = createRpcClient({ transport: new RedisTransport({ host: "localhost", port: 6379 }) });
await client.connect();

const { result } = await client.send(doubler, { n: 21 }); // 42
```

## Contracts

`topic` is `<service>.<name>`. The first segment names the service that answers it.

| Option | |
|---|---|
| `request` | A zod schema. The caller checks it before sending and the service checks it again. |
| `response` | A zod schema the service checks before replying. Use `z.custom<T>()` to skip the check for large payloads. |
| `route` | Sends each call to the instance that owns its partition. `snowflakeShard(r => r.guildId)` uses Discord's shard formula, and `hashPartition(r => r.key)` hashes any string. Without a `route`, calls go to the live instances in turn. |
| `once` | Runs the handler at most once per call, even if two instances receive it. Use it for mutations. |
| `timeout` | The default deadline in milliseconds (10 seconds if unset). |

## Services

```ts
createMicroservice({
	transport,
	namespace: "my-app", // isolates applications on one Redis
	partitions: { count: 4, owned: [0, 1] }, // needed by routed contracts
	concurrency: 64,
	onError: error => log.error(error)
});
```

A handler receives `{ request, signal, deadline, partition }`. `signal` aborts at the deadline. If a handler throws `new RpcError("FORBIDDEN", "…")`, the caller gets that code and message. Any other error reaches the caller as `INTERNAL`, and its details go to `onError` only.

`stop()` stops taking calls, waits for running calls to reply or reach their deadline, and removes the instance from the registry.

## Clients

- `send(contract, input, { timeout, signal })` resolves the response or throws an `RpcError`.
- `broadcast(contract, input, { window, onError })` calls every live instance. It resolves with the successful responses once every instance has replied, or when the window ends (500 ms by default).

| Code | Meaning |
|---|---|
| `UNAVAILABLE` | No live instance owns the partition or serves the contract. This fails immediately instead of waiting for the timeout. |
| `TIMEOUT` | No reply arrived before the deadline. |
| `BUSY` | The instance was at its concurrency limit, or the client has 128 calls waiting. |
| `BAD_REQUEST` | The input failed the contract's schema. |
| `TOO_LARGE` | The request is over 320 KiB or the response is over 8 MiB. |
| `INTERNAL` | The handler failed unexpectedly. |

## Delivery

Delivery is at most once. If an instance stops mid-call, the caller times out, and nothing retries the call, because it may have completed before its reply was lost. A dropped subscriber connection rejects waiting calls with `UNAVAILABLE`.

Each instance heartbeats an entry in `rpc:<ns>:<service>:instances` every 5 seconds, and the entry expires after 15. Clients read the registry to learn the partition count, to pick an instance for unrouted calls, and to know how many broadcast replies to expect. They cache it for 2 seconds, and read it again when a publish reaches no subscriber.

## Transports

`RedisTransport` takes ioredis options (`host`, `port`, …), a `url`, or an existing `redis` connection, which it never closes. It subscribes on a duplicate connection. `MemoryTransport` from `@repaint/rpc/memory` runs everything in-process for tests. A client and a service can share one transport.

## Reading the code

A call starts in `client/Client.ts` and ends in `service/Service.ts`. Each file's main function lists its steps and the files they live in.

| File | Role |
|---|---|
| `client/Client.ts` | `send` and `broadcast`: validate, wait, publish |
| `client/Requests.ts` | Validates the input and builds the request message |
| `client/ServiceDirectory.ts` | Reads the registry and picks the channel a call goes to |
| `client/PendingCalls.ts` | Calls waiting for a reply, with their timeouts |
| `service/Service.ts` | Subscribes, receives calls, refuses what it can't take |
| `service/RunHandler.ts` | Claims run-once calls, validates, runs the handler |
| `service/Replies.ts` | Publishes replies to the caller's inbox |
| `service/ActiveCalls.ts` | Running calls, for the concurrency limit and draining on stop |
| `service/Heartbeat.ts` | Keeps the instance's registry entry alive |
| `Channels.ts` | The name of every channel and key |
| `Protocol.ts` | The request and reply messages, and their parsers |

## Checks

```sh
bun run --cwd repaint/pkg/rpc test
RPC_REDIS_URL=redis://localhost:6379/15 bun run --cwd repaint/pkg/rpc test # also runs against Redis
```
