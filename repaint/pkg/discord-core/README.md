<div align="center">
	<a href="../../../README.md"><img src="../../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/discord-core</h1>
	<p>
		Part of <a href="../../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

discord-core is the part of Repaint that talks to Discord. It keeps Discord's event names
and REST concepts, then turns API payloads into typed plain objects with dates,
bitfields, collections, helpers, and type guards.

discord-core follows a discordgo-style API: REST methods live on the client, gateway
events use Discord's uppercase names, and application concerns belong to the
consumer. It does not include a command framework or entity managers.

## Package status

discord-core is a private package in the Repaint workspace. Other workspace packages can
depend on it with:

```json
{
	"dependencies": {
		"@repaint/discord-core": "workspace:*"
	}
}
```

The package emits ESM, CommonJS, and TypeScript declarations.

## Quick start

```ts
import { GatewayIntentBits } from "@discordjs/core";
import { Events, Client } from "@repaint/discord-core";

const client = new Client({
	intents: [
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildMessages,
		GatewayIntentBits.MessageContent
	]
});

client.once(Events.Ready, readyClient => {
	console.log(`Logged in as ${readyClient.user.username}`);
});

client.on(Events.MessageCreate, message => {
	console.log(`${message.author.username}: ${message.content}`);
});

await client.login(process.env.BOT_TOKEN!);
```

Call `client.destroy()` during shutdown. It closes the gateway and shard IPC,
stops the REST sweepers, and clears retained state.

## External gateway connections

Use an optional Redis Pub/Sub or Streams transport to keep gateway connections in a
standalone relay while restarting application workers. See [Gateway transports](Gateway.md)
for configuration, synchronization guarantees, and runnable source examples.

## Events

discord-core exposes Discord gateway event names without renaming them. The `Events`
object provides typed constants, and string literals infer the same listener
arguments.

```ts
client.on(Events.MessageCreate, message => {
	console.log(message.id);
});

client.on("MESSAGE_CREATE", message => {
	console.log(message.id);
});
```

Events with dedicated handlers receive discord-core structures and cache context. For
example, `MESSAGE_UPDATE` supplies the retained old message when one exists and
the patched new message. Other Discord dispatches receive an owned payload with
recursive camel-case field names.

Two discord-core-specific events cover diagnostics and raw gateway access:

```ts
client.on(Events.Debug, message => {
	console.debug(message);
});

client.on(Events.Raw, packet => {
	console.log(packet.t, packet.d);
});
```

`Events.Raw` emits the untouched Discord dispatch before discord-core processes it.

## Structures

Transformers create plain objects instead of class instances. Shared
prototypes hold computed properties and methods, which keeps retained objects
small without giving up helpers.

discord-core structures use these conventions:

- Discord snake-case fields become camel-case fields.
- Timestamp strings and snowflake timestamps become `Date` and numeric fields.
- Permission and flag values become typed bitfields.
- Missing arrays and maps become empty collections where the API permits them.
- Optional nullable values use `null` when absence is part of the public shape.
- Partial gateway updates patch transformed structures without replacing their
  identity.

Embedded member payloads preserve fields they omit. Member `deaf` and `mute`
are `undefined` when Discord has not supplied those values. User payloads also
preserve omitted enrichment fields; explicit `null` clears them. Live members
and messages share weak user identities across user-store eviction, without
keeping those users in the store or exempting them from its capacity limit.

Messages resolve guild context from their payload, retained channel, or retained
message. If none supplies that context, `guildId` is `undefined`, both `inGuild()`
and `inDM()` return false, and `url` is `null`. A known DM has `guildId: null`.

`GUILD_CREATE` and `GUILD_DELETE` listeners receive
`(guild, guildId, unavailable)`. The guild can be `null` when it is not retained.
Temporary unavailability marks retained guilds with `unavailable: true`; actual
removal evicts their state. An available guild-create resets the flag.

Channel permission resolution applies timeout restrictions after overwrites,
with owner and administrator exemptions. A thread requires its retained parent
channel: `permissionsFor()` throws if the parent is missing. Fetch that parent
before resolving permissions when channel retention is incomplete.

For permissions computed by Discord without relying on retained roles or
channels, use the REST methods. Each returns a `PermissionsBitField`:

```ts
const guildPermissions = await client.fetchGuildMemberPermissions(guildId, userId);
const channelPermissions = await client.fetchChannelMemberPermissions(channelId, userId);
const rolePermissions = await client.fetchGuildRolePermissions(guildId, roleId);
const channelRolePermissions = await client.fetchChannelRolePermissions(channelId, roleId, {
	implicit: false
});
```

Channel queries default to `implicit: true`, which lets Discord mask permissions
when ViewChannel or voice/stage Connect is missing. Discord skips this masking
for bot members. Role queries combine the specified role with @everyone;
channel queries also apply their overwrites, using the parent for threads.
Channel endpoints require ViewChannel and, for voice/stage channels, Connect.

These methods always request Discord and accept request cancellation options.
They do not update state: computed permissions cannot replace a role's own
permission flags, a member's role assignments, or channel overwrites. Existing
`permissionsFor()` and `permissionsIn()` helpers still resolve locally.

Modal submissions support both ActionRow children and Label-wrapped components.
Use `getCheckboxValue()`, `getCheckboxGroupValues()`, `getRadioGroupValue()`, and
`getColorPickerValue()` for the corresponding modal controls. A color is an RGB
integer.

Structures also expose focused helpers:

```ts
client.on(Events.MessageCreate, message => {
	console.log(message.url);
	console.log(message.author.displayName);

	if (message.member && message.channel?.isGuildBased()) {
		const permissions = message.channel.permissionsFor(message.member);
		const samePermissions = message.member.permissionsIn(message.channel);

		console.log(permissions.bitField === samePermissions.bitField);
	}
});
```

Channel and interaction unions include type guards such as `isGuildBased()`,
`isTextBased()`, `isThread()`, `isChatInputCommand()`, and `isModalSubmit()`.

### External stores

State-backed structures can be serialized directly for Redis, IPC, or another
JSON store. The returned types describe the stored shape: dates and bitfields
become strings, maps become entry arrays, nested structures are serialized, and
methods and internal client references are omitted.

```ts
import { messageFromJSON } from "@repaint/discord-core";

await redis.set(`message:${message.id}`, JSON.stringify(message));

const stored = await redis.get(`message:${message.id}`);
if (!stored) return;

const restored = messageFromJSON(client, stored);
client.state.messages.set(restored.id, restored);

console.log(restored.createdAt instanceof Date); // true
console.log(restored.author.displayAvatarURL());
```

`userFromJSON`, `roleFromJSON`, `memberFromJSON`, `guildFromJSON`,
`channelFromJSON`, `messageFromJSON`, `presenceFromJSON`, and
`voiceStateFromJSON` accept either parsed data or the JSON string returned by an
external store. They restore shared prototypes, nested discord-core structures, dates,
bitfields, and maps without making REST requests or automatically mutating
state.

The corresponding `UserJSON`, `RoleJSON`, `MemberJSON`, `GuildJSON`,
`ChannelJSON`, `MessageJSON`, `PresenceJSON`, and `VoiceStateJSON` types are
exported when a typed storage adapter needs the exact persisted shape.

Message substructures have the same typed storage support. `EmbedJSON`,
`MessageComponentJSON`, `AttachmentJSON`, and `MessageApplicationJSON` describe
their serialized shapes, while `embedFromJSON`, `messageComponentFromJSON`,
`attachmentFromJSON`, and `messageApplicationFromJSON` restore processed dates,
bitfields, users, and nested application data. These restorers are also used by
`messageFromJSON`, including for embeds and components inside forwarded-message
snapshots.

## Interactions

discord-core emits separate types for chat-input commands, context-menu commands,
autocomplete, buttons, overflow menu items, each select-menu kind, and modal
submissions. Type guards narrow the interaction before you access variant-specific fields.

```ts
client.on(Events.InteractionCreate, async interaction => {
	if (!interaction.isChatInputCommand()) return;
	if (interaction.commandName !== "echo") return;

	const text = interaction.options.getString("text", true);

	await client.createInteractionReply(interaction, {
		content: text
	});

	console.log(interaction.replied); // true
});
```

Command option resolvers support strings, integers, numbers, booleans, users,
members, roles, channels, mentionables, and attachments. Context-menu
interactions expose `targetUser` or `targetMessage` and matching resolver
methods.

Concrete interaction types accept a location context when your application has
already established where the interaction came from. A guild context makes
`guildId`, `member`, and `user` non-null without changing the runtime object:

```ts
import type { ChatInputCommandInteraction } from "@repaint/discord-core";

async function execute(interaction: ChatInputCommandInteraction<"guild">) {
	console.log(interaction.guildId);
	console.log(interaction.member.highestRole);
	console.log(interaction.user.username);
}
```

Use `"dm"` for a known direct-message interaction. With the default
`"unknown"` context, `guildId` and `member` remain nullable while `user` is
always available on commands, autocomplete interactions, components, and modal
submissions. Gateway listeners receive the default context because Discord can
send either location; call `inGuild()` or `inDM()` before passing an interaction
to a context-specific handler.

Modal fields use the same resolver pattern:

```ts
client.on(Events.InteractionCreate, async interaction => {
	if (!interaction.isModalSubmit()) return;

	const reason = interaction.fields.getTextInputValue("reason");

	await client.createInteractionReply(interaction, {
		content: `Received: ${reason}`
	});
});
```

Structure-aware response methods update `interaction.deferred` and
`interaction.replied`. Low-level ID-and-token overloads remain available for
callers that do not retain an interaction structure.

## REST

REST methods live on `Client`. They accept Discord request shapes from
`@discordjs/core` and return transformed discord-core structures.

```ts
const sent = await client.createChannelMessage(channelId, {
	content: "Hello from Client"
});

const fetched = await client.fetchChannelMessage(channelId, sent.id);

await client.editChannelMessage(channelId, fetched.id, {
	content: "Edited through Client"
});

await client.deleteChannelMessage(channelId, fetched.id, {
	reason: "Cleanup"
});
```

Singular fetch methods backed by `client.state` resolve retained structures
before making a REST request. Pass `force: true` when fresh data from Discord is
required:

```ts
const cachedOrFetched = await client.fetchUser(userId);
const refreshed = await client.fetchUser(userId, { force: true });
```

This applies to singular messages, channels, roles, guilds, members, users, and
voice states, including current-user variants. Collection endpoints still use
REST because a configurable store may contain only part of the corresponding
Discord collection. When retention for a structure is disabled, its fetch
method naturally falls through to REST every time.

Send a DM by user ID without managing the DM channel yourself:

```ts
await client.createDMMessage(userId, {
	content: "Hello from Client"
});
```

discord-core reuses a retained DM channel for that user. If the channel store uses the
`None` strategy, no matching channel exists, or `force: true` is provided, discord-core
opens the channel through Discord before sending the message.

State exposes the same constant-time lookup for manual use:

```ts
const channelId = client.state.dmChannelIds.get(userId);
const channel = client.state.getDMChannel(userId);
```

`dmChannelIds` maps recipient user IDs to retained channel IDs.
`getDMChannel()` resolves the channel and refreshes its age when the channel
store uses LRU retention.

The client covers application commands, channels, messages, guilds, members,
roles, moderation, webhooks, threads, interactions, invites, emojis, stickers,
scheduled events, soundboards, automod, monetization, OAuth2, and other Discord
v10 routes. Request option objects accept an `AbortSignal`; mutation routes add
audit-log reasons where Discord supports them.

The underlying `REST` and `WebSocketManager` instances remain available as
`client.rest` and `client.gateway` for low-level access.

## State retention

`client.state` contains stores for guilds, channels, roles, users, members,
messages, presences, and voice states. Each store accepts one retention policy:

| Strategy | Behavior                                                               |
| -------- | ---------------------------------------------------------------------- |
| `None`   | Transforms incoming data without retaining it.                         |
| `Map`    | Retains entries until an event or caller removes them.                 |
| `LRU`    | Retains entries with an optional maximum size, TTL, and pin predicate. |

Default policies:

| Store                    | Default                                              |
| ------------------------ | ---------------------------------------------------- |
| Guilds, channels, roles  | `Map`                                                |
| Users, members, messages | `LRU` with a five-minute TTL and 100,000-entry limit |
| Presences, voice states  | `None`                                               |

Configure only the stores that need different behavior:

```ts
const client = new Client({
	intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
	state: {
		messages: { strategy: "None" },
		members: {
			strategy: "LRU",
			max: 50_000,
			ttl: 10 * 60 * 1000,
			updateAgeOnGet: true,
			pin: member => trustedMemberIds.has(member.id)
		},
		presences: { strategy: "None" }
	}
});
```

Stores provide `get`, `peek`, `has`, `set`, `upsert`, `patch`, `delete`,
iteration, and predicate-based deletion. `peek` reads an LRU entry without
refreshing its age. Entries accepted by `pin` remain outside the LRU's TTL and
capacity limits, but explicit deletion and clearing still remove them. discord-core
automatically pins its own member in every guild when the member store uses
LRU retention. `None` continues to retain no members.

Update events create isolated old-value snapshots only when that event has a
listener. Retained state is still updated when there are no listeners. Message
authors and their embedded members reuse the same normalized user.

Guild and channel cleanup use ownership indexes containing retained entry IDs.
Store writes, replacements, deletion, and eviction maintain those indexes.
Use store operations when changing ownership fields such as `guildId` or
`channelId`; directly mutating those fields bypasses index maintenance.

## Sharding

`ShardingManager` runs one or more Discord shards in each child process. Set
`shardsPerWorker` to control the grouping.

Unexpected worker exits restart after an exponential delay: `respawnDelay`
defaults to 1 second and `respawnMaxDelay` caps it at 30 seconds. The delay
resets after a worker remains continuously ready for `respawnResetAfter`
(60 seconds by default). Brief READY handshakes do not reset a crash loop.
The `respawnScheduled(shard, delay)` hook reports scheduled retries. Explicit
`kill()` cancels pending retries, and `respawn()` restarts immediately. Set
`respawn: false` to disable automatic restarts.

Manager entrypoint:

```ts
import { fileURLToPath } from "node:url";
import { ShardingManager } from "@repaint/discord-core";

const token = process.env.BOT_TOKEN!;
const workerFile = fileURLToPath(new URL("./worker.js", import.meta.url));

const manager = new ShardingManager(workerFile, {
	token,
	totalShards: "auto",
	shardsPerWorker: 5,
	env: { BOT_TOKEN: token }
});

await manager.spawn();
```

Worker entrypoint:

```ts
import { GatewayIntentBits } from "@discordjs/core";
import { Events, Client } from "@repaint/discord-core";

const client = new Client({
	intents: [GatewayIntentBits.Guilds]
});

client.once(Events.Ready, readyClient => {
	console.log(`Worker owns shards ${readyClient.shard?.ids.join(", ")}`);
});

await client.login(process.env.BOT_TOKEN!);
```

The manager injects `DISCORD_SHARD_ID`, `DISCORD_SHARD_IDS`, and
`DISCORD_SHARD_COUNT`. The client reads those values and reports readiness after
all shards assigned to its process finish their READY handshake.

For multi-machine deployments, give each machine a disjoint `shardList` and the
same `totalShards` value. Your process manager or deployment system must assign
those ranges; discord-core coordinates workers on one host through Node IPC.

The manager and workers support application messages, `broadcastEval`, and
`fetchValues`. Pass captured values through the serializable `context` option
when broadcasting a function.

## Development

Run package checks from the repository root:

```sh
bun run --cwd repaint/pkg/discord-core typecheck
bun run --cwd repaint/pkg/discord-core lint
bun run --cwd repaint/pkg/discord-core compile
```

The build writes ESM, CommonJS, source maps, and declarations to
`repaint/pkg/discord-core/dist`.

## License

discord-core uses the repository's AGPL-3.0-only license.
