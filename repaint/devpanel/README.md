<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Dev panel</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

The developer panel, for the people who run Repaint, not for server owners. It queries the production database, with a query builder whose choices come from the schema or as raw SQL, edits single rows, changes servers' plans, raises single limits for a server, makes plan keys, handles data erasure requests, and records everything done in it.

Dev access can do anything to anyone's data, so the panel is built to be the hardest thing in the repo to get into. If you change anything about how signing in works, read this first.

## How it keeps people out

- **Only listed developers.** `DEVPANEL_DEVELOPERS` lists Discord user IDs. It's read from the environment, never the database, so nothing written to the database can make someone a developer. Someone removed from the list is signed out at their next request.
- **Two steps to sign in.** Discord OAuth proves who someone is (scope `identify` only; the token is revoked as soon as the user is read, and never stored). Then a six-digit code from their authenticator app finishes it. Codes are checked in constant time, can't be reused, and five wrong ones in 15 minutes end the session.
- **One more code to change anything.** A session starts read-only. Its first write (a SQL write, an edited row, a plan change, a raised limit, a key, an erasure) asks for another code; after that, the session can write until it ends. Until then, the SQL console runs in a read-only transaction.
- **Short sessions.** Sessions live in Redis under the `devpanel:` prefix, keyed by a hash of the cookie. They last 8 hours at most and end after 30 minutes idle. The cookie is `__Host-`, `HttpOnly`, `Secure` and `SameSite=Strict`. Signing in again replaces any older session.
- **Every request is checked.** Each server function checks the session, and anything that changes something also checks the session's CSRF token, on top of the origin check and `SameSite=Strict`.
- **Browser hardening.** A nonce-based CSP, no framing, `no-store` caching, `noindex`, and images only from itself and Discord's CDN. Nothing server-side reaches the browser bundle.
- **Everything is audited.** Sign-ins, refused sign-ins, wrong codes, every query (with whether it ran read-only), every edited row, every plan change, raised limit, key and erasure go to the `DevAuditEntry` table, and to the panel's log. A SQL query could edit the table, so the log is the copy to trust: ship it somewhere the panel can't reach.

## Setting it up

1. Make each developer's authenticator secret:

     ```sh
     bun run --cwd repaint/devpanel totp <their Discord user ID>
     ```

     It prints the `id:secret` entry for `DEVPANEL_TOTP_SECRETS`, and a link to add the secret to an authenticator app. It writes nothing to disk.

2. Set the environment (see `.env.example`): the Discord app's client ID and secret, `DEVPANEL_ORIGIN`, `DEVPANEL_DEVELOPERS`, `DEVPANEL_TOTP_SECRETS`, `DEVPANEL_DATABASE_URL`, `DEVPANEL_READ_DATABASE_URL` and `DEVPANEL_REDIS_URL`. The panel refuses to start if any is missing or invalid.
3. Add `<DEVPANEL_ORIGIN>/callback` as a redirect on the Discord app.
4. Apply the migrations if `ErasureRequest` and `DevAuditEntry` don't exist yet: `bun run prisma:deploy`.

## Deploying

- Give it its own subdomain, such as `dev.paint.blue`, and its own database login with full access, so its access can be revoked without touching the bot's.
- Set `DEVPANEL_TRUST_PROXY=true` only behind a reverse proxy that sets `X-Forwarded-For` itself, or audit entries could record a forged address.
- On Railway, set `DEVPANEL_ADDRESS_HEADER=x-real-ip` instead. Railway always overwrites that header with the caller's address, also behind Cloudflare.
- If you can, put the subdomain behind Cloudflare Access or a VPN as well. Nothing in the panel depends on it, but it keeps the sign-in page itself out of reach.

## Running it

```sh
bun run --cwd repaint/devpanel dev    # http://localhost:3007
bun run --cwd repaint/devpanel test
bun run --cwd repaint/devpanel typecheck
bun run --cwd repaint/devpanel lint
```
