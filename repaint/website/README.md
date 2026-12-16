<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Website</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

Repaint's public site at `paint.blue` (`@repaint/website`): the home page, the docs, the privacy policy and the terms of service. It's a TanStack Start app, server rendered so every page ships its own title, description and embed tags. Paste any link in Discord and it unfurls properly.

It never talks to the bot or to Redis. Apart from the form for erasure requests, it only needs to know where to send people.

## Running it

```sh
bun run --cwd repaint/website dev
```

It runs on `http://127.0.0.1:3005`.

| Variable            | What it's for                                                            |
| ------------------- | ------------------------------------------------------------------------ |
| `DISCORD_CLIENT_ID` | The bot's application ID. Without it, the "Add to Discord" buttons hide  |
| `WEBSITE_ORIGIN`    | The site's own URL, for canonical and embed links (`https://paint.blue`) |
| `DASHBOARD_ORIGIN`  | Where "Open dashboard" goes (`https://dashboard.paint.blue`)             |
| `API_ORIGIN`        | The Plugin API's address in the code sample (`https://api.paint.blue`)   |

"Add to Discord" links to Discord's install page with only the client ID, so it uses the install settings (scopes and permissions) from the Developer Portal.

## Looks

It shares the dashboard's look on purpose. `src/styles/globals.css` starts with a copy of the dashboard's colour tokens, and the paint roller and drips come from the dashboard's `Paint.tsx`. If the palette changes there, change it here too.

The motion is plain CSS and React state, with no animation library:

- **The hero** loops a channel filling with spam until the paint roller crosses it. It's the same diagonal roll the dashboard plays between pages, measured in container units so it fits any box.
- **The feature demos** loop only while they're on screen.
- **Sections** rise in once as they scroll into view. They're only hidden once a script has run, so nothing is lost without JavaScript.

With reduced motion on, every demo shows its final state, still.

## Docs

The docs at `/docs` are MDX files in `src/docs/pages`. To add a guide:

1. Add it to `src/docs/Navigation.ts`, which holds its title, its description and its place in the sidebar.
2. Write `src/docs/pages/<slug>.mdx`. The components it can use, such as `<Chat>`, `<Options>` and `<Limits>`, are listed in `src/components/docs/Prose.tsx`.

A link to a docs page or heading that doesn't exist fails the build.

Commands, plan limits, variables, signals and default messages aren't written by hand. A bot test reads them from the bot's code and writes `src/docs/reference/*.json`. It fails when they're out of date. To refresh them, compile the bot and run this from `repaint/backend/bot`:

```sh
bunx vitest run tests/docs -u
```

Guides are written by hand, so a change to a feature or to a setting's name has to reach its guide too.

## Legal pages

`src/routes/privacy.tsx` and `src/routes/terms.tsx` hold the policy and the terms as plain JSX. Each starts with an `UPDATED` date. Change it with any edit that changes what they say.

The privacy policy describes what the code actually stores and for how long. When a feature starts storing something new, or a retention period, provider or plan limit changes, the policy has to change with it. The plan numbers on the home page are also copied by hand from `repaint/pkg/config/src/Tiers.ts`.

## Checks

```sh
bun run --cwd repaint/website typecheck
bun run --cwd repaint/website lint
```
