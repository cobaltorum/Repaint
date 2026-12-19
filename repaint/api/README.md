<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Plugin API</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

The public HTTP API (`@repaint/api`) that third-party apps call to send Repaint signals about what they see in a server, and read back the cases those signals end up in.

It's intentionally dumb. It holds no database and never talks to Discord. It checks each request's shape and size, rate-limits by address, and passes the call to the bot over Redis. The bot checks the plugin key on every call and does everything else. Shared types live in [`packages/plugins`](../../packages/plugins/README.md).

## Calls

Everything except `/health` needs a plugin key: `Authorization: Bearer tk1.…`.

| Call                 | What it does                                                |
| -------------------- | ----------------------------------------------------------- |
| `GET /health`        | Is it up? No key needed.                                    |
| `GET /v1/me`         | Whose key is this, and which kinds has the app declared?    |
| `PUT /v1/manifest`   | Declares the app's signal kinds                             |
| `POST /v1/signals`   | Sends up to 50 signals and gaps, each answered individually |
| `POST /v1/heartbeat` | "Still running", so cases don't mark the app as quiet       |
| `GET /v1/cases`      | Lists the cases the app's signals are in, by last change    |
| `GET /v1/cases/:id`  | Reads one case                                              |

It uses no cookies and sends no CORS headers. Run it on its own subdomain, such as `api.repaint.example`.

## Running it

```sh
cp repaint/api/.env.example repaint/api/.env   # then fill it in
bun run compile --filter=@repaint/api
node --enable-source-maps repaint/api/dist/index.js
```

The bot needs `PLUGIN_REDIS_URL` (the same Redis) and `PLUGIN_SECRET_KEY` set to answer.

| Variable              | Default  | What it's for                                                                           |
| --------------------- | -------- | --------------------------------------------------------------------------------------- |
| `DISCORD_CLIENT_ID`   | required | Names the calls to the bot                                                              |
| `PLUGIN_REDIS_URL`    | required | Where calls to the bot go                                                               |
| `API_PORT`            | `3004`   | Port to listen on                                                                       |
| `API_TRUSTED_PROXIES` | `1`      | How many proxies in front to trust for the caller's IP                                  |
| `API_ADDRESS_HEADER`  | none     | Header with the caller's IP, read instead of `X-Forwarded-For` (`x-real-ip` on Railway) |
| `API_ADDRESS_LIMIT`   | `1200`   | Requests per minute per address, per instance                                           |

## Locking down Redis

The bot trusts dashboard calls to say who's acting, so **this service must not be able to make dashboard calls**. Either give it a Redis of its own, or a Redis user that can only reach the plugin channels (`rpc:<application id>-plugins:*`). Channel restrictions need Redis 6.2 or newer. The bot shares this user, so it also needs the counting commands:

```text
ACL SETUSER repaint-plugins on >CHANGE_ME resetkeys resetchannels \
  ~rpc:APPLICATION_ID-plugins:* &rpc:APPLICATION_ID-plugins:* \
  +publish +subscribe +unsubscribe +ping +info +multi +exec \
  +set +incr +pexpire +hset +hgetall +hdel
```

Heads up: these permissions were worked out from the code and haven't been tested against a real ACL setup yet.

## Checks

```sh
bun run --cwd repaint/api typecheck
bun run --cwd repaint/api lint
```
