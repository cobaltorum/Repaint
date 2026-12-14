<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Website</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.mx">Website</a>
		·
		<a href="https://dashboard.paint.mx">Dashboard</a>
	</p>
</div>

Repaint's public site at `paint.mx` (`@repaint/website`): the home page, the privacy policy and the terms of service. It's a TanStack Start app, server rendered so every page ships its own title, description and embed tags. Paste any link in Discord and it unfurls properly.

It talks to nothing. No database, no Redis, no bot. It just needs to know where to send people.

## Running it

```sh
bun run --cwd repaint/website dev
```

It runs on `http://127.0.0.1:3005`.

| Variable            | What it's for                                                            |
| ------------------- | ------------------------------------------------------------------------ |
| `DISCORD_CLIENT_ID` | The bot's application ID. Without it, the "Add to Discord" buttons hide  |
| `WEBSITE_ORIGIN`    | The site's own URL, for canonical and embed links (`https://paint.mx`) |
| `DASHBOARD_ORIGIN`  | Where "Open dashboard" goes (`https://dashboard.paint.mx`)             |
| `API_ORIGIN`        | The Plugin API's address in the code sample (`https://api.paint.mx`)   |

"Add to Discord" links to Discord's install page with only the client ID, so it uses the install settings (scopes and permissions) from the Developer Portal.

## Looks

It shares the dashboard's look on purpose. `src/styles/globals.css` starts with a copy of the dashboard's colour tokens, and the paint roller and drips come from the dashboard's `Paint.tsx`. If the palette changes there, change it here too.

The motion is plain CSS and React state, with no animation library:

- **The hero** loops a channel filling with spam until the paint roller crosses it. It's the same diagonal roll the dashboard plays between pages, measured in container units so it fits any box.
- **The feature demos** loop only while they're on screen.
- **Sections** rise in once as they scroll into view. They're only hidden once a script has run, so nothing is lost without JavaScript.

With reduced motion on, every demo shows its final state, still.

## Legal pages

`src/routes/privacy.tsx` and `src/routes/terms.tsx` hold the policy and the terms as plain JSX. Each starts with an `UPDATED` date. Change it with any edit that changes what they say.

The privacy policy describes what the code actually stores and for how long. When a feature starts storing something new, or a retention period, provider or plan limit changes, the policy has to change with it. The plan numbers on the home page are also copied by hand from `repaint/pkg/config/src/Tiers.ts`.

## Checks

```sh
bun run --cwd repaint/website typecheck
bun run --cwd repaint/website lint
```
